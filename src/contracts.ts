import type { z } from "zod";
import type { Config } from "./config.js";
import type { ErrorCode, ErrorEffect, MailError } from "./errors.js";
import type * as Mail from "./types.js";

export const TOOL_NAMES = Object.freeze([
  "account_status", "list_folders", "search_messages", "get_message", "get_thread",
  "list_attachments", "download_attachment", "mark", "flag", "unflag",
  "move_message", "archive", "create_draft", "update_draft", "list_drafts",
  "get_draft", "delete_draft", "reply_as_draft", "forward_as_draft", "send_draft",
] as const);
export type ToolName = typeof TOOL_NAMES[number];

export type CallOptions = {
  readonly signal?: AbortSignal;
  /** Absolute Unix milliseconds. Use the earliest of this and the operation budget. */
  readonly deadlineMs?: number;
};

// Internal adapter records. Never spread these onto a tool result.
export type FlagChange = { read: boolean; flagged?: never } | { flagged: boolean; read?: never };
type MoveSnapshot = Readonly<{
  stable_id: Mail.StableMessageId;
  message_id: Mail.MessageId;
  source: Mail.FolderInfo;
  destination: Mail.FolderInfo;
  subject: string;
  sender: Mail.MailAddress | null;
  internal_date: string;
  flags: readonly string[];
}>;
export type MovePlan = MoveSnapshot & { readonly kind: "message" };
export type DraftTrashPlan = MoveSnapshot & Mail.DraftKey & {
  readonly kind: "draft";
  recipients: Pick<Mail.DraftDetail, "to" | "cc" | "bcc">;
};

export type MessageSource = Omit<Mail.MessageDetail, "body"> & {
  body: string; // complete, normalized text for quotes and forwards
  date: string | null;
  references: string[];
  in_reply_to: string | null;
  attachments: Mail.AttachmentMeta[];
};

export type ResolvedAttachment = Mail.FileReview & { bytes: Buffer };
export type DraftContent = Mail.Recipients & {
  from: string;
  subject: string;
  body: string;
  date: string;
  internet_message_id: string;
  in_reply_to: string | null;
  references: string[];
  attachments: ResolvedAttachment[];
};
export type SentContent = DraftContent & { bcc: [] };
export type AppendRequest<Content extends DraftContent = DraftContent> = {
  readonly mime: Buffer;
  readonly expected: Content; // compare canonical fields, file metadata and hashes on read-back
};
export type DraftRef = {
  stable_id: Mail.StableMessageId;
  draft_id: Mail.DraftId;
  untracked_revision: Mail.Revision; // session fallback only, never evidence of a tracked save
};
export type StoredDraft<T> = { ref: DraftRef; message: T };
export type DraftView = Omit<Mail.DraftDetail, keyof Mail.DraftStatus>;
export type VerifiedDraft = StoredDraft<DraftView> & {
  content: DraftContent;
  /** All persistent flags for approval revalidation, never exposed on the wire. */
  flags: readonly string[];
};

export interface MailStore {
  /** All operations are scoped to one account. Authenticate lazily, read using PEEK. */
  status(options?: CallOptions): Promise<Mail.ImapStatus>;
  listFolders(input: Mail.ListFoldersInput, options?: CallOptions): Promise<Mail.Page<Mail.FolderInfo>>;
  resolveFolder(folder: Mail.FolderId | Mail.FolderRole, options?: CallOptions): Promise<Mail.FolderInfo>;
  searchMessages(input: Mail.SearchInput, options?: CallOptions): Promise<Mail.SearchPage>;
  getMessage(input: Mail.GetMessageInput, options?: CallOptions): Promise<Mail.MessageDetail>;
  getThread(input: Mail.ThreadInput, options?: CallOptions): Promise<Mail.ThreadView>;
  listAttachments(input: Mail.ListAttachmentsInput, options?: CallOptions): Promise<Mail.Page<Mail.AttachmentMeta>>;
  downloadAttachment(input: Mail.DownloadInput, options?: CallOptions): Promise<Mail.AttachmentChunk>;

  /** Fetch and parse a complete, bounded source. No private Bcc or raw MIME escapes. */
  fetchSource(id: Mail.MessageId, options?: CallOptions): Promise<MessageSource>;
  readAttachment(ref: Mail.AttachmentRef, options?: CallOptions): Promise<ResolvedAttachment>;
  setFlags(id: Mail.MessageId, change: FlagChange, options?: CallOptions): Promise<Mail.FlagResult>;

  /** Release the lock before approval. Revalidate the plan under lock before UID MOVE. */
  prepareMove(input: Mail.MoveInput, options?: CallOptions): Promise<MovePlan>;
  moveMessage(plan: MovePlan, options?: CallOptions): Promise<Mail.MoveResult>;

  /** Resolve the session handle without IMAP so C can check prior receipts first. */
  resolveDraft(id: Mail.DraftId): DraftRef;
  listDrafts(input: Mail.ListDraftsInput, options?: CallOptions): Promise<Mail.Page<StoredDraft<Mail.MessageSummary>>>;
  getDraft(input: Mail.GetDraftInput & Mail.DraftKey, options?: CallOptions): Promise<StoredDraft<DraftView>>;
  /** Re-fetch the exact live draft with complete editable fields and decoded files. */
  findDraft(key: Mail.DraftKey, options?: CallOptions): Promise<VerifiedDraft>;
  /** APPEND once with \Draft and \Seen. Return only a verified read-back and first page. */
  appendDraft(input: AppendRequest & { revision: Mail.Revision }, options?: CallOptions): Promise<VerifiedDraft>;
  prepareDraftTrash(key: Mail.DraftKey, options?: CallOptions): Promise<DraftTrashPlan>;
  deleteDraftToTrash(plan: DraftTrashPlan, options?: CallOptions): Promise<Mail.MoveResult>;

  /** "missing" requires a conclusive negative lookup. Ambiguity is "unverified". */
  findSent(expected: SentContent, options?: CallOptions): Promise<Mail.SentCopy>;
  /** One authorized filing of the Bcc-free wire bytes with \Seen only, then verify. */
  appendSent(input: AppendRequest<SentContent>, options?: CallOptions): Promise<Mail.SentCopy>;
  close(): Promise<void>;
}

export type ApprovalDecision = "accept" | "decline" | "cancel" | "unsupported";
export type ApprovalRequest = {
  title: string;
  summary: string;
  /** Exactly one required boolean without an affirmative default. */
  fields: readonly [{ name: "approve_send" | "approve_move"; label: string }];
};
export interface ApprovalGateway {
  readonly available: boolean;
  /** Bound to the current MCP request. Accept only a correlated, exact true answer. */
  requestApproval(request: ApprovalRequest, options?: CallOptions): Promise<ApprovalDecision>;
}

// The ledger is account-scoped. Hash stable IDs before storage. All transitions
// compare the exact revision and pending claim in a short, durable transaction.
export type RevisionKey = Readonly<{ stable_id: Mail.StableMessageId; revision: Mail.Revision }>;
export type TrackedRevision = RevisionKey & Readonly<{
  semantic_sha256: string;
  internet_message_id: string;
}>;
export type Acceptance = Readonly<{
  state: "accepted" | "partial";
  accepted_at: string;
  accepted_count: number;
  rejected_count: number;
}>;
export type SubmissionOutcome = Acceptance | { state: "rejected" | "uncertain" };
export type LedgerEntry = {
  revision: Mail.Revision;
  revision_state: Mail.RevisionState;
  submission: Mail.SubmissionState;
  semantic_sha256: string | null;
  internet_message_id: string | null;
  attempt_id: string | null;
  receipt: (Acceptance & { sent_copy: Mail.SentCopy }) | null;
};
export type ChangeClaim<K extends "edit" | "trash"> = RevisionKey & Readonly<{
  kind: K;
  claim_id: string;
}>;
export type SubmissionIntent = TrackedRevision & Readonly<{
  envelope_sha256: string;
  wire_sha256: string;
  recipient_count: number;
}>;
export type SubmissionClaim = SubmissionIntent & Readonly<{
  attempt_id: string;
  reserved_at: string;
}>;

export interface Ledger {
  available(): Promise<boolean>;
  /** Null means untracked. Unavailable or corrupt storage must fail separately. */
  lookup(id: Mail.StableMessageId): Promise<LedgerEntry | null>;
  track(saved: TrackedRevision): Promise<void>;
  claimEdit(current: TrackedRevision): Promise<ChangeClaim<"edit">>;
  /** Supersede the old revision and activate the verified replacement atomically. */
  completeEdit(claim: ChangeClaim<"edit">, replacement: TrackedRevision): Promise<void>;
  claimTrash(key: RevisionKey, state: Exclude<Mail.RevisionState, "blocked">): Promise<ChangeClaim<"trash">>;
  completeTrash(claim: ChangeClaim<"trash">): Promise<void>;
  /** Release only on definite non-execution. Block ambiguous writes across restarts. */
  abortChange(claim: ChangeClaim<"edit" | "trash">, outcome: "no_effect" | "uncertain"): Promise<void>;
  /** A known replacement exists but activation failed. Block both copies. */
  blockEdit(claim: ChangeClaim<"edit">, replacement: TrackedRevision): Promise<void>;

  /** Check eligibility, replay block, account concurrency and rolling limit together. */
  reserveSubmission(intent: SubmissionIntent, nowMs: number): Promise<SubmissionClaim>;
  recordSubmission(claim: SubmissionClaim, outcome: SubmissionOutcome): Promise<void>;
  /** Return true to the sole filing winner after full acceptance and conclusive absence. */
  claimFiling(claim: SubmissionClaim): Promise<boolean>;
  recordSentCopy(claim: SubmissionClaim, status: Mail.SentCopy): Promise<void>;
  close(): Promise<void>;
}

export type FrozenMessage = Readonly<{
  envelope: Readonly<{ from: string; to: readonly string[] }>; // all To, Cc and Bcc
  wire: Buffer; // private, Bcc-free copy bound to the wire digest
}>;
export type SmtpOutcome =
  | (Acceptance & { rejected_recipients?: string[] })
  | { state: "rejected" | "uncertain" };

export interface SmtpProbe {
  readonly authenticated: boolean;
  /** Enabled sessions only. AUTH then QUIT, without any message commands. */
  probe(options?: CallOptions): Promise<void>;
}
export interface Submitter extends SmtpProbe {
  /** A single DATA attempt. Check both frozen digests against the durable claim. */
  submit(claim: SubmissionClaim, message: FrozenMessage, options?: CallOptions): Promise<SmtpOutcome>;
  close(): Promise<void>;
}

export type LogEvent = {
  event: "startup" | "shutdown" | "tool" | "connect" | "disconnect" | "retry" | "error";
  tool?: ToolName;
  duration_ms?: number;
  retry_count?: number;
  code?: ErrorCode;
  effect?: ErrorEffect;
  incident_id?: string;
};
/** Emit allowlisted, redacted fields on stderr only. Never forward arbitrary objects. */
export interface Logger {
  log(event: LogEvent): void;
}

export interface ToolContext extends CallOptions {
  readonly config: Config;
  readonly store: MailStore;
  readonly submitter: Submitter;
  readonly approval: ApprovalGateway;
  readonly ledger: Ledger;
  readonly logger: Logger;
  now(): number; // Unix milliseconds
}

export type ToolEnvelope<T> = { ok: true; data: T } | { ok: false; error: MailError };

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const flag = { ...read, readOnlyHint: false, destructiveHint: true };
const change = { ...flag, idempotentHint: false };
const compose = { ...change, destructiveHint: false };
export const TOOL_ANNOTATIONS = {
  account_status: read, list_folders: read, search_messages: read, get_message: read,
  get_thread: read, list_attachments: read, download_attachment: read,
  mark: flag, flag, unflag: flag, move_message: change, archive: change,
  create_draft: compose, update_draft: change, list_drafts: read, get_draft: read,
  delete_draft: change, reply_as_draft: compose, forward_as_draft: compose, send_draft: change,
} as const satisfies Record<ToolName, ToolAnnotations>;

export interface ToolDefinition<
  Input extends z.ZodObject = z.ZodObject,
  Output extends z.ZodObject = z.ZodObject,
> {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: Input;
  /** The successful data object. A adds the common success/error envelope at registration. */
  outputSchema: Output;
  annotations: ToolAnnotations;
  handler(input: z.output<Input>, ctx: ToolContext): Promise<z.output<Output>>;
}

// Preserve schema inference while authoring a heterogeneous ToolDefinition[].
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(
  tool: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  return tool;
}
