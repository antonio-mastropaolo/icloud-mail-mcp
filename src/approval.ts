import { LIMITS, TIMEOUTS } from "./config.js";
import type { ApprovalRequest, CallOptions, ToolContext } from "./contracts.js";
import { IcloudMailError } from "./errors.js";

export function options(ctx: ToolContext, deadlineMs = ctx.deadlineMs): CallOptions {
  if (ctx.signal?.aborted || (deadlineMs !== undefined && ctx.now() >= deadlineMs)) {
    throw new IcloudMailError("TIMEOUT");
  }
  return { signal: ctx.signal, deadlineMs };
}

export function checkExpiry(ctx: ToolContext, expiry: number): void {
  if (ctx.now() >= expiry) throw new IcloudMailError("CONFIRMATION_EXPIRED");
  if (ctx.signal?.aborted) throw new IcloudMailError("CONFIRMATION_DECLINED");
}

// Keep mailbox text literal on both plain-text and Markdown clients. A backtick
// inside a field cannot terminate the block. Preserve ordinary line breaks.
export function escapeReview(text: string): string {
  return text.replace(/[`<>&\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, char =>
    char === "\n" ? char : char.split("").map(unit =>
      "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
    ).join(""),
  );
}

export function card(
  name: "approve_send" | "approve_move", title: string, label: string, data: object,
): ApprovalRequest {
  // Keep untrusted values in JSON strings. Prevent invisible direction
  // changes and literal markup from disguising a field or an action.
  const summary = escapeReview(JSON.stringify(data, null, 2));
  const request = { title, summary, fields: [{ name, label }] } as const;
  if (Buffer.byteLength(JSON.stringify(request)) > LIMITS.reviewBytes) {
    throw new IcloudMailError("LIMIT_EXCEEDED", { service: "approval" });
  }
  return request;
}

export async function approve(ctx: ToolContext, request: ApprovalRequest, expires = Infinity): Promise<number> {
  if (!ctx.approval.available) throw new IcloudMailError("CONFIRMATION_REQUIRED");
  const deadline = Math.min(ctx.now() + TIMEOUTS.approvalMs, expires, ctx.deadlineMs ?? Infinity);
  checkExpiry(ctx, deadline);
  const decision = await ctx.approval.requestApproval(request, options(ctx, deadline));
  checkExpiry(ctx, deadline);
  if (decision === "unsupported") throw new IcloudMailError("CONFIRMATION_REQUIRED");
  if (decision !== "accept") throw new IcloudMailError("CONFIRMATION_DECLINED");
  return deadline;
}
