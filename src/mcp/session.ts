import type { ClientCapabilities, ServerContext } from "@modelcontextprotocol/server";
import { publicConfig, TIMEOUTS, type MailConfig } from "../config.js";
import {
  TOOL_ANNOTATIONS, type Ledger, type Logger, type MailStore, type Submitter,
  type ToolContext, type ToolDefinition, type ToolName,
} from "../contracts.js";
import { createLedger } from "../drafts/ledger.js";
import { IcloudMailError } from "../errors.js";
import { createImapMailStore } from "../imap/index.js";
import { createSmtpSubmitter } from "../smtp/index.js";
import { createApprovalGateway } from "./approval.js";

function budget(name: ToolName, input: Record<string, unknown>): number {
  const t = TIMEOUTS;
  if (TOOL_ANNOTATIONS[name].readOnlyHint) return t.readMs;
  if (name === "move_message" || name === "delete_draft") return t.draftWriteMs + t.approvalMs;
  if (name === "send_draft" && input.action === "confirm") {
    return t.draftWriteMs + t.approvalMs + t.smtpConnectMs + t.greetingMs +
      t.smtpUploadMs + t.smtpFinalMs + t.sentFilingMs;
  }
  return t.draftWriteMs;
}

const defaults = {
  store: createImapMailStore,
  submitter: createSmtpSubmitter,
  ledger: createLedger,
};

/** Own one account and all of its resources for exactly one MCP connection. */
export function createSession(settings: MailConfig, logger: Logger, factories = defaults) {
  const config = publicConfig(settings);
  const stop = new AbortController();
  const active = new Set<Promise<unknown>>();
  let store: MailStore | undefined;
  let submitter: Submitter | undefined;
  let ledger: Ledger | undefined;
  let closing: Promise<void> | undefined;

  function checkOpen() {
    if (stop.signal.aborted) throw new IcloudMailError("UNAVAILABLE");
  }

  function smtp() {
    checkOpen();
    if (!config.allowSend) throw new IcloudMailError("SEND_DISABLED");
    return submitter ??= factories.submitter(settings, logger);
  }

  // The shared ToolContext has one Submitter slot. Status may only probe AUTH.
  const probe: Submitter = {
    get authenticated() { return submitter?.authenticated ?? false; },
    probe: options => smtp().probe(options),
    async submit() { throw new IcloudMailError("PERMISSION_DENIED"); },
    async close() { /* Only the session owns the connection. */ },
  };

  async function run(
    tool: ToolDefinition, input: Record<string, unknown>,
    request: ServerContext["mcpReq"], capabilities: ClientCapabilities | undefined,
  ) {
    checkOpen();
    config.requireAccount();
    if (request.signal.aborted) throw new IcloudMailError("TIMEOUT");

    const lifetime = new AbortController();
    const ms = budget(tool.name, input);
    const signal = AbortSignal.any([stop.signal, request.signal, lifetime.signal]);
    const deadlineMs = Date.now() + ms;
    const timer = setTimeout(() => lifetime.abort(new IcloudMailError("TIMEOUT")), ms).unref();
    const context: ToolContext = {
      config, logger, signal, deadlineMs, now: Date.now,
      approval: createApprovalGateway(request, capabilities, { signal, deadlineMs }),
      get store() {
        checkOpen();
        return store ??= factories.store(settings, logger);
      },
      get submitter() {
        if (tool.name === "account_status") return probe;
        if (tool.name !== "send_draft") throw new IcloudMailError("PERMISSION_DENIED");
        return smtp();
      },
      get ledger() {
        if (!ledger) checkOpen();
        return ledger ??= factories.ledger(config, logger);
      },
    };
    // Interrupt the underlying operation via its signal. Racing a timeout against
    // the handler could discard a definitive write or SMTP acceptance.
    let task: Promise<unknown> | undefined;
    try {
      task = tool.handler(input, context);
      active.add(task);
      return await task;
    } finally {
      if (task) active.delete(task);
      clearTimeout(timer);
      lifetime.abort();
    }
  }

  async function closeAdapter(adapter?: MailStore | Submitter | Ledger) {
    try {
      await adapter?.close();
    } catch {
      logger.log({ event: "error", code: "INTERNAL_ERROR" });
    }
  }

  async function shutdown() {
    stop.abort();
    // Let existing handlers record final outcomes before closing durable state.
    // Never release claims on their behalf.
    await Promise.allSettled([closeAdapter(store), closeAdapter(submitter), ...active]);
    await closeAdapter(ledger);
    logger.log({ event: "shutdown" });
  }

  return { run, close: () => closing ??= shutdown() };
}

export type Session = ReturnType<typeof createSession>;
