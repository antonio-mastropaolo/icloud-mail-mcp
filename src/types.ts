import { randomBytes } from "node:crypto";
import { z } from "zod";

// A public reference is meaningful only in the issuing account/session table.
// Check the kind at the schema boundary, then check membership and expiry in the store.
const prefixes = {
  folder: "f_", message: "m_", draft: "d_", attachment: "a_",
  revision: "r_", cursor: "c_", confirmation: "t_",
} as const;

type HandleKind = keyof typeof prefixes;
type Handle<K extends HandleKind> = string & z.$brand<K>;

export function handleSchema<K extends HandleKind>(kind: K) {
  return z.string().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/).startsWith(prefixes[kind]).brand<K>();
}

export function mintHandle<K extends HandleKind>(kind: K): Handle<K> {
  return (prefixes[kind] + randomBytes(24).toString("base64url")) as Handle<K>;
}

export type FolderId = Handle<"folder">;
export type MessageId = Handle<"message">;
export type DraftId = Handle<"draft">;
export type AttachmentId = Handle<"attachment">;
export type Revision = Handle<"revision">;
export type Cursor = Handle<"cursor">;
export type ConfirmationToken = Handle<"confirmation">;

// Private, stable within one account. The folder is the exact IMAP path. Never
// expose this reversible key on the wire or store it unhashed in the ledger.
const uid = z.string().regex(/^[1-9][0-9]{0,9}$/).refine(value => Number(value) <= 0xffff_ffff);
const tupleSchema = z.tuple([z.string().min(1), uid, uid]);
export type MessageIdentity = { folder: string; uidvalidity: string; uid: string };
export type StableMessageId = string & z.$brand<"stableMessage">;

export function encodeMessageId({ folder, uidvalidity, uid }: MessageIdentity): StableMessageId {
  const tuple = tupleSchema.parse([folder, uidvalidity, uid]);
  return Buffer.from(JSON.stringify(tuple)).toString("base64url") as StableMessageId;
}

export function decodeMessageId(id: StableMessageId): MessageIdentity {
  const [folder, uidvalidity, uid] = tupleSchema.parse(
    JSON.parse(Buffer.from(id, "base64url").toString("utf8")),
  );
  const identity = { folder, uidvalidity, uid };
  if (encodeMessageId(identity) !== id) throw new TypeError("Invalid message identity");
  return identity;
}

// Wire types. Dates with a time are ISO 8601 UTC. Text offsets count Unicode scalars.
export type PageInput = { limit?: number; cursor?: Cursor };
export type BriefInput = { snippet_chars?: number };
export type ReadInput = { max_chars?: number; body_cursor?: Cursor };
export type Page<T> = { items: T[]; next_cursor: Cursor | null };
export type FolderRole = "inbox" | "drafts" | "sent" | "trash" | "junk" | "archive";
export type FolderRoles = Partial<Record<FolderRole, FolderId>>;

export type FolderInfo = {
  folder_id: FolderId;
  path: string;
  delimiter: string | null;
  role: FolderRole | null;
  selectable: boolean;
  total: number | null;
  unread: number | null;
};

export type ImapStatus = {
  account_masked: string;
  imap: "authenticated";
  roles: FolderRoles;
  can_move: boolean;
  can_save_draft: boolean;
  can_update_draft: boolean;
};

export type AccountStatusInput = { check_smtp?: boolean };
export type AccountStatus = ImapStatus & {
  smtp: "disabled" | "not_checked" | "authenticated";
  allow_send: boolean;
  form_available: boolean;
  send_ready: boolean;
};

export type ListFoldersInput = PageInput & { include_counts?: boolean };
export type SearchFilters = {
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  since?: string; // inclusive calendar date, YYYY-MM-DD
  before?: string; // exclusive calendar date
  unseen?: boolean;
  flagged?: boolean;
  has_attachment?: boolean;
};
export type SearchInput = SearchFilters & PageInput & BriefInput & { folder?: FolderId | "inbox" };
export type MessageKey = { message_id: MessageId };
export type GetMessageInput = MessageKey & ReadInput;
export type ThreadInput = MessageKey & PageInput & BriefInput & { include_sent?: boolean };

export type MailAddress = { name: string | null; address: string };
export type MessageFlags = { read: boolean; flagged: boolean };
export type MessageSummary = MessageKey & MessageFlags & {
  folder_id: FolderId;
  sender: MailAddress | null;
  subject: string;
  clipped: boolean;
  internal_date: string;
  has_attachment: boolean | null;
  snippet?: string;
};

export type Coverage = { scanned: number; partial: boolean; reasons: string[] };
export type SearchPage = Page<MessageSummary> & Coverage & {
  folder_id: FolderId;
  since: string | null;
  before: string | null;
  high_water_uid: string;
};

export type ThreadView = Page<MessageSummary> & Coverage & {
  anchor_message_id: MessageId;
  folders: FolderId[];
  method: "references";
  window_per_folder: number;
};

export type BodyPage = {
  text: string;
  source: "plain" | "html" | "none";
  offset_chars: number;
  truncated: boolean;
  next_body_cursor: Cursor | null;
};

export type MessageDetail = MessageKey & MessageFlags & {
  folder_id: FolderId;
  internal_date: string;
  from: MailAddress[];
  reply_to: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  internet_message_id: string | null;
  headers_incomplete: boolean;
  body: BodyPage;
};

export type AttachmentRef = MessageKey & { attachment_id: AttachmentId };
export type ListAttachmentsInput = MessageKey & PageInput & { include_inline?: boolean };
export type DownloadInput = AttachmentRef & { max_bytes?: number; cursor?: Cursor };
export type AttachmentMeta = {
  attachment_id: AttachmentId;
  filename: string | null;
  content_type: string;
  size_bytes: number | null;
  inline: boolean;
  metadata_incomplete: boolean;
};
export type AttachmentChunk = AttachmentRef & {
  data_base64: string;
  offset_bytes: number;
  length_bytes: number;
  next_cursor: Cursor | null;
  sha256: string | null; // lowercase hex of the whole decoded file on the final page
};

export type MarkInput = MessageKey & { read: boolean };
export type FlagResult = MessageKey & MessageFlags & { changed: boolean };
export type MoveInput = MessageKey & { destination_folder: FolderId };
export type MoveResult = {
  old_message_id: MessageId;
  old_folder_id: FolderId;
  new_message_id: MessageId;
  new_folder_id: FolderId;
};

export type DraftKey = { draft_id: DraftId; revision: Revision };
export type Recipients = { to: string[]; cc: string[]; bcc: string[] };
export type DraftFields = Recipients & { subject: string; body: string; attachments: AttachmentRef[] };
export type DraftInput = Partial<DraftFields>;
// Require at least one field. The service also verifies a real change after normalization.
export type DraftPatch = {
  [K in keyof DraftFields]: Pick<DraftFields, K> & Partial<Omit<DraftFields, K>>;
}[keyof DraftFields];

export type UpdateDraftInput = DraftKey & { patch: DraftPatch };
export type ListDraftsInput = PageInput & BriefInput;
export type GetDraftInput = ReadInput & { draft_id: DraftId };
export type ReplyInput = MessageKey & { body: string; reply_all?: boolean; quote?: boolean };
export type ForwardInput = MessageKey & {
  to: string[];
  cc?: string[];
  bcc?: string[];
  note?: string;
  attachment_ids?: AttachmentId[];
};

export type RevisionState = "current" | "superseded" | "untracked" | "blocked";
export type SubmissionState =
  | "unattempted" | "in_progress" | "accepted" | "partial" | "rejected" | "uncertain" | "unknown";
export type DraftStatus = DraftKey & {
  revision_state: RevisionState;
  submission: SubmissionState;
};
export type DraftSummary = MessageSummary & DraftStatus;
export type DraftDetail = MessageDetail & DraftStatus & {
  bcc: MailAddress[];
  attachments: AttachmentMeta[];
};
export type SavedDraft = {
  draft: DraftDetail;
  verified: true;
  sent: false;
  warnings: string[];
};
export type UpdatedDraft = SavedDraft & {
  previous_draft_id: DraftId;
  changed_fields: (keyof DraftFields)[];
};
export type DeletedDraft = DraftKey & MoveResult;

export type SendInput = DraftKey & (
  | { action?: "preview"; confirmation_token?: never; confirm_subject?: never }
  | { action: "confirm"; confirmation_token: ConfirmationToken; confirm_subject: string }
);

export type FileReview = {
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  origin: AttachmentRef;
};
export type SendReview = Recipients & {
  from: string;
  subject: string;
  body: string;
  in_reply_to: string | null;
  attachments: FileReview[];
  warnings: string[];
  partial_acceptance_possible: true;
};
export type SendPreview = DraftKey & {
  state: "awaiting_confirmation";
  sent: false;
  preview: SendReview;
  confirmation_token: ConfirmationToken;
  expires_at: string;
};
export type SentCopy = "verified" | "missing" | "unverified";
export type SendReceipt = DraftKey & {
  state: "smtp_accepted" | "smtp_partial";
  smtp_accepted: true;
  internet_message_id: string;
  accepted_at: string;
  accepted_count: number;
  rejected_count: number;
  already_accepted: boolean;
  sent_copy: SentCopy;
  draft_retained: true;
  warnings: string[];
  rejected_recipients?: string[]; // immediate private result only, never persisted
};
