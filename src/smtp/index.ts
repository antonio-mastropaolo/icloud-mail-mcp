import { Readable } from "node:stream";
import type { NodemailerError } from "nodemailer";
import SMTPConnection, { type SMTPConnectionSendInfo } from "nodemailer/lib/smtp-connection";
import { LIMITS, TIMEOUTS, type MailConfig } from "../config.js";
import type { CallOptions, FrozenMessage, Logger, SmtpOutcome, SubmissionClaim, Submitter } from "../contracts.js";
import { sha256 } from "../mail/content.js";
import { envelopeHash, recipients, senderAllowed } from "../drafts/policy.js";
import { IcloudMailError, type ErrorCode } from "../errors.js";

function failure(code: ErrorCode) {
  return new IcloudMailError(code, { service: "smtp" });
}

function checkMessage(config: MailConfig, claim: SubmissionClaim, message: FrozenMessage): FrozenMessage {
  const wire = Buffer.from(message.wire);
  const envelope = { from: message.envelope.from, to: [...message.envelope.to] };
  const headerEnd = wire.indexOf("\r\n\r\n");
  const headers = wire.toString("latin1", 0, Math.min(headerEnd, LIMITS.headerBytes));
  const ids = headers.match(/^message-id:.*$/gim);
  if (!senderAllowed(config) || envelope.from !== config.requireAccount().email ||
      !envelope.to.length || claim.recipient_count !== envelope.to.length ||
      wire.length > LIMITS.wireBytes || headerEnd < 1 || headerEnd > LIMITS.headerBytes ||
      /^(?:resent-)?bcc\s*:/im.test(headers) ||
      ids?.length !== 1 || ids[0]?.slice("message-id:".length).trim() !== claim.internet_message_id ||
      sha256(wire) !== claim.wire_sha256 || envelopeHash(envelope) !== claim.envelope_sha256) {
    throw failure("SEND_BLOCKED");
  }
  recipients({ to: envelope.to });
  return { wire, envelope };
}

function classify(info: SMTPConnectionSendInfo, intended: readonly string[]): SmtpOutcome {
  const { accepted, rejected, response } = info;
  const reported = [...accepted, ...rejected];
  if (!/^2\d\d(?:[ -]|$)/.test(response) || !accepted.length || reported.length !== intended.length ||
      new Set(reported).size !== intended.length || !intended.every(address => reported.includes(address))) {
    return { state: "uncertain" };
  }
  return {
    state: rejected.length ? "partial" : "accepted", accepted_at: new Date().toISOString(),
    accepted_count: accepted.length, rejected_count: rejected.length,
    ...(rejected.length ? { rejected_recipients: [...rejected] } : {}),
  };
}

export function createSmtpSubmitter(config: MailConfig, _logger: Logger): Submitter {
  let authenticated = false;
  let closed = false;
  let refused = false;
  const cancelPending = new Set<() => void>();

  // A fresh Nodemailer connection per call exposes cancellation and the final
  // DATA callback. Only in-memory bytes enter send(), never paths or URLs.
  function run(options: CallOptions, message?: FrozenMessage): Promise<SmtpOutcome | undefined> {
    if (config.allowSend !== true) throw new IcloudMailError("SEND_DISABLED");
    if (closed) throw failure("UNAVAILABLE");
    if (refused) throw failure("AUTH_FAILED");
    if (cancelPending.size) throw failure("BUSY");
    const { email, appPassword } = config.requireCredentials();
    const { signal, deadlineMs = Infinity } = options;
    const ms = Math.min(deadlineMs - Date.now(), TIMEOUTS.smtpConnectMs + TIMEOUTS.smtpUploadMs + TIMEOUTS.smtpFinalMs);
    if (signal?.aborted || ms <= 0) throw failure("TIMEOUT");

    const connection = new SMTPConnection({
      ...config.smtp, name: "[127.0.0.1]",
      connectionTimeout: Math.min(ms, TIMEOUTS.smtpConnectMs), greetingTimeout: TIMEOUTS.greetingMs,
      socketTimeout: TIMEOUTS.smtpUploadMs, socketCloseTimeout: TIMEOUTS.logoutMs,
      logger: false, debug: false, transactionLog: false,
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      let sending = false;
      const timer = setTimeout(cancel, ms).unref();
      function finish(result?: SmtpOutcome | IcloudMailError) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        cancelPending.delete(cancel);
        if (result instanceof IcloudMailError) {
          authenticated = false;
          reject(result);
        } else {
          resolve(result);
        }
        // Cleanup must not discard a final, positive reply.
        try {
          if (result instanceof IcloudMailError || result?.state === "uncertain") {
            if (connection._socket) connection._socket.destroy();
          } else {
            connection.quit();
          }
        } catch {
          // A peer may already have closed the connection after DATA.
        }
        try {
          connection.close();
        } catch {
          // Do not let transport diagnostics escape an asynchronous callback.
        }
      }

      function cancel() {
        finish(sending ? { state: "uncertain" } : failure("TIMEOUT"));
      }

      function interrupted() {
        if (settled) return true;
        if (closed || signal?.aborted || Date.now() >= deadlineMs) {
          cancel();
          return true;
        }
        return false;
      }

      function failed(error?: NodemailerError) {
        if (settled) return;
        if (sending) {
          const negative = error?.responseCode !== undefined && error.responseCode >= 400 && error.responseCode < 600;
          if (error?.code === "EENVELOPE" || (error?.code === "EMESSAGE" &&
              (negative || error.command === "MAIL FROM"))) {
            finish({ state: "rejected" });
          } else {
            finish({ state: "uncertain" });
          }
          return;
        }
        if (error?.code === "EAUTH" && (error.responseCode ?? 500) >= 500) {
          refused = true;
          finish(failure("AUTH_FAILED"));
        } else if (connection.upgrading || error?.code === "ETLS" || error?.command === "STARTTLS" || error?.command === "EHLO") {
          finish(failure("TLS_ERROR"));
        } else {
          finish(failure(error?.code === "ETIMEDOUT" ? "TIMEOUT" : "UNAVAILABLE"));
        }
      }

      function sendBytes(frozen: FrozenMessage) {
        const { envelope, wire } = frozen;
        const source = Readable.from([wire]);
        source.once("end", () => {
          // Allow a long final DATA response only once the upload has drained.
          const socket = connection._socket;
          if (!socket || settled) return;
          const waitForReply = () => {
            if (!settled) socket.setTimeout(TIMEOUTS.smtpFinalMs);
          };
          if (socket.writableNeedDrain) socket.once("drain", waitForReply);
          else waitForReply();
        });
        sending = true;
        connection.send({ from: envelope.from, to: [...envelope.to], size: wire.length }, source, (error, info) => {
          if (settled) return;
          if (error) return failed(error);
          finish(classify(info, envelope.to));
        });
      }

      function loggedIn(error: NodemailerError | null) {
        if (interrupted()) return;
        if (error) return failed(error);
        if (!connection.authenticated) return finish(failure("AUTH_FAILED"));
        authenticated = true;
        if (!message) return finish();
        try {
          sendBytes(message);
        } catch {
          failed();
        }
      }

      function connected(error?: NodemailerError) {
        if (interrupted()) return;
        if (error) return failed(error);
        const socket = connection._socket;
        if (!connection.secure || !socket || !("authorized" in socket) || socket.authorized !== true) {
          return finish(failure("TLS_ERROR"));
        }
        if (!connection.allowsAuth) return finish(failure("AUTH_FAILED"));
        try {
          connection.login({ user: email, pass: appPassword }, loggedIn);
        } catch {
          failed();
        }
      }

      cancelPending.add(cancel);
      signal?.addEventListener("abort", cancel, { once: true });
      connection.on("error", failed);
      connection.once("end", () => failed());
      try {
        connection.connect(connected);
      } catch {
        failed();
      }
    });
  }

  return {
    get authenticated() { return !closed && authenticated; },
    async probe(options = {}) {
      await run(options);
    },
    async submit(claim, message, options = {}) {
      if (config.allowSend !== true) throw new IcloudMailError("SEND_DISABLED");
      if (!authenticated) throw failure("SEND_BLOCKED");
      return await run(options, checkMessage(config, claim, message)) ?? { state: "uncertain" };
    },
    async close() {
      closed = true;
      for (const cancel of cancelPending) cancel();
    },
  };
}
