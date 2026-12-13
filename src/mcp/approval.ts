import {
  SdkError, SdkErrorCode, type ClientCapabilities, type ServerContext,
} from "@modelcontextprotocol/server";
import { escapeReview } from "../approval.js";
import { LIMITS, TIMEOUTS } from "../config.js";
import type { ApprovalGateway, ApprovalRequest, CallOptions } from "../contracts.js";
import { IcloudMailError } from "../errors.js";

type Request = Pick<ServerContext["mcpReq"], "id" | "elicitInput" | "signal">;

function review({ title, summary, fields }: ApprovalRequest) {
  if (fields.length !== 1) throw new IcloudMailError("CONFIRMATION_INVALID");
  const [{ name, label }] = fields;
  if (!title.trim() || !summary.trim() || !label.trim() ||
      (name !== "approve_send" && name !== "approve_move")) {
    throw new IcloudMailError("CONFIRMATION_INVALID");
  }
  const message = escapeReview(title) + "\n\n```text\n" + escapeReview(summary) + "\n```";
  const control = escapeReview(label);
  if (Buffer.byteLength(message) + Buffer.byteLength(control) > LIMITS.reviewBytes) {
    throw new IcloudMailError("LIMIT_EXCEEDED", { service: "approval" });
  }
  return {
    mode: "form" as const,
    message,
    requestedSchema: {
      type: "object" as const,
      properties: { [name]: { type: "boolean" as const, title: control } },
      required: [name],
      additionalProperties: false,
    },
  };
}

/** One challenge per invocation. Only the SDK's correlated response can resolve it. */
export function createApprovalGateway(
  request: Request,
  capabilities: ClientCapabilities | undefined,
  call: CallOptions,
  now = Date.now,
): ApprovalGateway {
  const available = Boolean(capabilities?.elicitation?.form);
  let consumed = false;
  return {
    available,
    async requestApproval(card, options = {}) {
      if (!available) return "unsupported";
      if (consumed) throw new IcloudMailError("CONFIRMATION_INVALID");
      consumed = true;
      const form = review(card);
      const field = card.fields[0].name;
      const deadline = Math.min(
        now() + TIMEOUTS.approvalMs, call.deadlineMs ?? Infinity, options.deadlineMs ?? Infinity,
      );
      const remaining = deadline - now();
      if (!(remaining > 0)) throw new IcloudMailError("CONFIRMATION_EXPIRED");
      const signals = [request.signal];
      if (call.signal) signals.push(call.signal);
      if (options.signal) signals.push(options.signal);
      const signal = AbortSignal.any(signals);
      if (signal.aborted) return "cancel";

      // The SDK can transmit an abort reason in notifications/cancelled. Keep
      // client and adapter reasons private, including on session shutdown.
      const pending = new AbortController();
      const cancel = () => pending.abort();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const result = await request.elicitInput(form, {
          relatedRequestId: request.id, signal: pending.signal, timeout: remaining,
        });
        if (signal.aborted) return "cancel";
        if (now() >= deadline) throw new IcloudMailError("CONFIRMATION_EXPIRED");
        if (result.action === "cancel" || result.action === "decline") return result.action;
        const { content } = result;
        if (result.action !== "accept" || !content || Object.keys(content).length !== 1 ||
            !Object.hasOwn(content, field) || typeof content[field] !== "boolean") {
          throw new IcloudMailError("CONFIRMATION_INVALID");
        }
        return content[field] ? "accept" : "decline";
      } catch (error) {
        if (signal.aborted) return "cancel";
        if (now() >= deadline || (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) {
          throw new IcloudMailError("CONFIRMATION_EXPIRED");
        }
        if (error instanceof SdkError && error.code === SdkErrorCode.CapabilityNotSupported) {
          return "unsupported";
        }
        throw new IcloudMailError("CONFIRMATION_INVALID");
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
  };
}
