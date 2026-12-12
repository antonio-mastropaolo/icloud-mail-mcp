import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

export type ErrorService = "config" | "imap" | "smtp" | "approval" | "server";
export type ErrorEffect = "none" | "partial" | "unknown";

// Only these messages cross the adapter boundary. Never interpolate library errors,
// server replies, environment values or message content into a tool error.
const catalog = {
  INVALID_ARGUMENT: ["server", "Invalid tool arguments.", "Check the fields, addresses, date range and requested changes."],
  CONFIG_REQUIRED: ["config", "Mail configuration is missing or invalid.", "Check ICLOUD_EMAIL and private settings, then restart."],
  APP_PASSWORD_REQUIRED: ["config", "ICLOUD_APP_PASSWORD is missing or invalid.", "Enable two-factor authentication, configure an app-specific password privately and restart."],
  AUTH_FAILED: ["imap", "Mail authentication failed.", "Check the account and app-specific password privately, then restart."],
  TLS_ERROR: ["imap", "A secure connection could not be verified.", "Check the clock and network trust. Keep certificate verification enabled."],
  PERMISSION_DENIED: ["imap", "This operation is forbidden.", "Check mailbox access and the requested action."],
  RATE_LIMITED: ["server", "The request rate limit was reached.", "Wait for the cooldown. Never schedule a send automatically."],
  QUOTA_EXCEEDED: ["imap", "Mailbox storage is full.", "Resolve the quota in Mail and inspect any affected copy."],
  BUSY: ["server", "The service is busy.", "Wait for the current operation to finish."],
  TIMEOUT: ["server", "The operation timed out.", "Check connectivity and narrow the read."],
  UNAVAILABLE: ["server", "The service is temporarily unavailable.", "Check connectivity and service availability."],
  NOT_FOUND: ["imap", "The item could not be found.", "Refresh the search or attachment list."],
  DRAFT_NOT_FOUND: ["imap", "The draft could not be found.", "Refresh the draft list."],
  FOLDER_NOT_FOUND: ["imap", "The folder is missing or ambiguous.", "Refresh the folder list or use Mail."],
  STALE_ID: ["imap", "The reference is no longer valid.", "Rediscover the item and its dependent references."],
  INVALID_CURSOR: ["server", "The continuation is invalid or expired.", "Restart the query."],
  SEARCH_UNSUPPORTED: ["imap", "The search filters cannot be honored.", "Choose a narrower supported search."],
  LIMIT_EXCEEDED: ["server", "A safety limit was exceeded.", "Reduce the scope or open the complete item in Mail."],
  MIME_UNSUPPORTED: ["imap", "This message cannot be processed safely.", "Open the complete message in Mail."],
  CAPABILITY_UNAVAILABLE: ["server", "A required capability is unavailable.", "Use Mail for this action."],
  WRITE_UNCERTAIN: ["imap", "The flag change may have applied.", "Read the current flags before deciding what to do."],
  MOVE_UNCERTAIN: ["imap", "The move could not be verified.", "Inspect both folders before taking further action."],
  DRAFT_CHANGED: ["imap", "The draft changed.", "Reload and review the current draft."],
  DRAFT_SAVE_UNCERTAIN: ["imap", "The draft may have been saved.", "Inspect Drafts without repeating the save."],
  DRAFT_UPDATE_PARTIAL: ["server", "The new draft could not be activated safely.", "Inspect both copies in Mail and keep both blocked."],
  SEND_DISABLED: ["config", "Sending is disabled.", "Keep the draft. The owner can change ICLOUD_ALLOW_SEND privately and restart."],
  SEND_BLOCKED: ["server", "A prerequisite for safe sending is missing.", "Check status, sender, recipients, draft contents and private storage or use Mail."],
  CONFIRM_SUBJECT_MISMATCH: ["approval", "The confirmation subject differs from the draft.", "Read the complete saved subject and verify the selected draft."],
  CONFIRMATION_REQUIRED: ["approval", "A trusted approval form is required.", "Leave the item unchanged and use a compatible interactive client."],
  CONFIRMATION_DECLINED: ["approval", "Approval was declined or canceled.", "Stop without requesting approval again."],
  CONFIRMATION_EXPIRED: ["approval", "The confirmation expired.", "Discard it and check status before requesting a fresh review."],
  CONFIRMATION_INVALID: ["approval", "The confirmation is invalid or already used.", "Discard it and check status before requesting a fresh review."],
  SEND_IN_PROGRESS: ["server", "Submission is already in progress.", "Wait and inspect the draft status."],
  SEND_REJECTED: ["smtp", "The submission was rejected.", "Correct the recipients or policy issue and obtain new approval."],
  SEND_UNCERTAIN: ["smtp", "SMTP acceptance could not be established.", "Check Sent with the owner. Never retry or recreate this send automatically."],
  INTERNAL_ERROR: ["server", "An unexpected error occurred.", "Check the current state and report the incident identifier if available."],
} as const satisfies Record<string, readonly [ErrorService, string, string]>;

export type WireErrorCode = keyof typeof catalog;
// Keep the temporary factory failure out of published tool schemas.
export type ErrorCode = WireErrorCode | "NOT_IMPLEMENTED";
export const ERROR_CODES = Object.freeze(Object.keys(catalog) as WireErrorCode[]);

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);
export const errorSchema = z.strictObject({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  hint: z.string(),
  service: z.enum(["config", "imap", "smtp", "approval", "server"]),
  retryable: z.boolean(),
  effect: z.enum(["none", "partial", "unknown"]),
  retry_after_seconds: z.int().positive().optional(),
  known_ids: z.array(opaqueId.regex(/^[fmdar]_/)).max(8).optional(),
  // Only a locally generated Message-ID may be included for reconciliation.
  internet_message_id: z.string().max(256).regex(/^<[A-Za-z0-9._-]{16,}@[A-Za-z0-9.-]+>$/).optional(),
  incident_id: opaqueId.optional(),
});
export type MailError = z.infer<typeof errorSchema>;
export type ErrorOptions = Partial<Pick<MailError,
  "service" | "effect" | "retry_after_seconds" | "known_ids" | "internet_message_id" | "incident_id"
>> & { retryable?: boolean };

const effects: Partial<Record<WireErrorCode, ErrorEffect>> = {
  WRITE_UNCERTAIN: "unknown",
  MOVE_UNCERTAIN: "unknown",
  DRAFT_SAVE_UNCERTAIN: "unknown",
  DRAFT_UPDATE_PARTIAL: "partial",
  SEND_UNCERTAIN: "unknown",
};
const transient = new Set<ErrorCode>(["BUSY", "TIMEOUT", "UNAVAILABLE", "RATE_LIMITED"]);

export class IcloudMailError extends Error {
  readonly code: ErrorCode;
  readonly hint: string;
  readonly service: ErrorService;
  readonly effect: ErrorEffect;
  readonly retryable: boolean;
  private readonly details: Partial<MailError>;

  constructor(code: ErrorCode, options: ErrorOptions = {}) {
    const wireCode = code === "NOT_IMPLEMENTED" ? "CAPABILITY_UNAVAILABLE" : code;
    const [service, message, hint] = catalog[wireCode];
    super(message);
    this.name = "IcloudMailError";
    this.code = code;
    this.hint = hint;
    this.service = options.service ?? service;
    this.effect = effects[wireCode] ?? options.effect ?? "none";
    // Set retryable only for a transient read. The MCP boundary also checks the tool hint.
    this.retryable = options.retryable === true && transient.has(code) && this.effect === "none";
    this.details = {};
    for (const key of ["retry_after_seconds", "known_ids", "internet_message_id", "incident_id"] as const) {
      const field = errorSchema.shape[key].safeParse(options[key]);
      if (field.success && field.data !== undefined) Object.assign(this.details, { [key]: field.data });
    }
  }

  toJSON(): MailError {
    const code = this.code === "NOT_IMPLEMENTED" ? "CAPABILITY_UNAVAILABLE" : this.code;
    return {
      code, message: catalog[code][1], hint: this.hint, service: this.service,
      retryable: this.retryable, effect: this.effect, ...this.details,
    };
  }
}

export function asIcloudMailError(error: unknown): IcloudMailError {
  if (error instanceof IcloudMailError) return error;
  return new IcloudMailError("INTERNAL_ERROR", { incident_id: randomUUID() });
}

export function toToolError(error: unknown, readOnly = false) {
  const payload = asIcloudMailError(error).toJSON();
  if (!readOnly) payload.retryable = false;
  const structuredContent = { ok: false as const, error: payload };
  return {
    isError: true,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  } satisfies CallToolResult;
}

const sensitiveLabel = /(?:^|[^a-z])(?:auth(?:enticate|orization)?|login|bearer|basic|pass(?:word)?|passwd|token|secret)(?:[^a-z]|$)/i;
const appPassword = /\b[a-z]{4}(?:-[a-z]{4}){3}\b/i;

// Defense in depth for allowlisted diagnostics. Discard the whole sensitive
// string, including multi-line protocol continuations. Never traverse objects,
// invoke their getters or stringify arbitrary nested exceptions.
export function redact(value: unknown, secrets: readonly string[] = []): string {
  const hidden = "[REDACTED]";
  if (value instanceof IcloudMailError) return value.code;
  if (typeof value !== "string") return hidden;
  if (/@|password/i.test(value) || sensitiveLabel.test(value) || appPassword.test(value)) {
    return hidden;
  }
  for (const secret of secrets) {
    if (!secret) continue;
    const bytes = Buffer.from(secret);
    if (value.includes(secret) || value.includes(encodeURIComponent(bytes.toString())) ||
        value.includes(bytes.toString("base64").replace(/=+$/, "")) ||
        value.includes(bytes.toString("base64url")) || value.includes(bytes.toString("hex"))) {
      return hidden;
    }
  }
  return value.replace(/\p{Cc}|\p{Cf}/gu, " ");
}
