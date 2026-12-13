import type { AppendResponseObject } from "imapflow";
import { LIMITS } from "../config.js";
import type {
  AppendRequest, DraftContent, DraftView, ResolvedAttachment, SentContent, VerifiedDraft,
} from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import { headerBlock, parseHeaders, parseMime } from "../mail/mime.js";
import { safeFilename, semanticHash, sha256 } from "../mail/content.js";
import { paginateBody, type Projection } from "../mail/text.js";
import type { DraftKey, GetDraftInput, ReadInput, Revision, SentCopy } from "../types.js";
import { fields, files, persistentFlags, projection, record, requireStructure, sourceBytes, type RecordData } from "./fetch.js";
import { validUid } from "./ids.js";
import { searchUids } from "./search.js";
import type { Operation, Selection } from "./session.js";
import { requireDraft } from "./write.js";

function view(op: Operation, data: RecordData, body: Projection, revision: Revision, input: ReadInput = {}): DraftView {
  const header = { ...fields(data), bcc: data.headers.bcc, attachments: files(op, data) };
  const draft = op.handles.draft(data.id);
  const context = { ...header, draft_id: draft.draft_id, revision, revision_state: "superseded", submission: "unattempted" };
  return { ...header, body: paginateBody(op.handles, ["draft", draft.draft_id, revision], body, input, context) };
}

// A verified revision must be reproducible as one plain-text body and the
// same selected files. Reject extra alternatives and hidden routing headers.
async function canonical(op: Operation, data: RecordData): Promise<DraftContent> {
  const structure = requireStructure(data);
  const h = data.headers;
  const from = h.from[0];
  if (data.selected.nonSticky || !structure.editable || h.headers_incomplete || !from || h.from.length !== 1 ||
      !h.internet_message_id || !h.date || h.reply_to.length || h.fields.has("sender") ||
      [...h.fields.keys()].some(field => field.startsWith("resent-")) ||
      [...h.from, ...h.to, ...h.cc, ...h.bcc].some(address => address.name)) {
    throw new IcloudMailError("MIME_UNSUPPORTED");
  }
  const source = await sourceBytes(op, data.row);
  if (!headerBlock(source).equals(headerBlock(data.row.headers!))) throw new IcloudMailError("DRAFT_CHANGED");
  const parsed = await parseMime(source, true);
  if (parsed.hasHtml || parsed.files.length !== structure.files.length) throw new IcloudMailError("MIME_UNSUPPORTED");
  const metadata = files(op, data);
  const attachments = parsed.files.map((file, index): ResolvedAttachment => {
    const part = structure.files[index]!;
    const meta = metadata[index]!;
    if (!file.filename || !safeFilename(file.filename) || part.section !== file.section ||
        file.filename !== meta.filename || file.type !== meta.content_type || meta.inline || meta.metadata_incomplete) {
      throw new IcloudMailError("MIME_UNSUPPORTED");
    }
    return {
      origin: { message_id: data.id, attachment_id: meta.attachment_id },
      filename: file.filename, content_type: file.type, bytes: file.bytes, size_bytes: file.bytes.length, sha256: sha256(file.bytes),
    };
  });
  return {
    from: from.address, to: h.to.map(a => a.address), cc: h.cc.map(a => a.address), bcc: h.bcc.map(a => a.address),
    subject: h.subject, date: h.date, internet_message_id: h.internet_message_id, references: h.references,
    in_reply_to: h.in_reply_to, body: parsed.projection.text, attachments,
  };
}

function verified(op: Operation, data: RecordData, revision: Revision, content: DraftContent): VerifiedDraft {
  const body: Projection = { text: content.body, source: content.body ? "plain" : "none" };
  return {
    ref: op.handles.draft(data.id), message: view(op, data, body, revision),
    content, flags: persistentFlags(data.flags),
  };
}

async function live<T>(op: Operation, key: DraftKey, use: (data: RecordData) => Promise<T>) {
  const ref = op.handles.resolveDraft(key.draft_id);
  const id = op.handles.liveMessage(ref);
  const folder = await op.folder("drafts");
  if (folder.path !== op.handles.identity(id).folder) throw new IcloudMailError("DRAFT_NOT_FOUND");
  return op.withMessage(id, false, async (selected, uid) => {
    const data = await record(op, selected, uid).catch(error => {
      if (error instanceof IcloudMailError && error.code === "NOT_FOUND") throw new IcloudMailError("DRAFT_NOT_FOUND");
      throw error;
    });
    requireDraft(data);
    return use(data);
  });
}

export function getDraft(op: Operation, key: DraftKey & GetDraftInput) {
  return live(op, key, async data => ({
    ref: op.handles.draft(data.id), message: view(op, data, await projection(op, data), key.revision, key),
  }));
}

export function findDraft(op: Operation, key: DraftKey) {
  return live(op, key, async data => verified(op, data, key.revision, await canonical(op, data)));
}

async function sentStatus(op: Operation, selected: Selection, expected: SentContent): Promise<SentCopy> {
  if (selected.nonSticky) return "unverified";
  if (!selected.box.exists) return "missing";
  const ids = await searchUids(op, { header: { "Message-ID": expected.internet_message_id } });
  if (!ids.length) return "missing";
  if (ids.length !== 1) return "unverified";
  const data = await record(op, selected, ids[0]!);
  if (data.flags.has("\\draft") || data.flags.has("\\deleted") || data.headers.fields.has("bcc")) return "unverified";
  return semanticHash(expected) === semanticHash(await canonical(op, data)) ? "verified" : "unverified";
}

export async function findSent(op: Operation, expected: SentContent): Promise<SentCopy> {
  const folder = await op.folder("sent");
  return op.select(folder, false, selected => sentStatus(op, selected, expected)).catch(() => "unverified" as const);
}

type Attempt = { validity: string; next: number; result?: AppendResponseObject };

async function readBack(op: Operation, selected: Selection, attempt: Attempt, input: AppendRequest, draft: boolean) {
  const { result, next, validity } = attempt;
  if (selected.nonSticky || selected.validity !== validity ||
      (result?.uidValidity !== undefined && String(result.uidValidity) !== validity)) {
    throw new IcloudMailError("STALE_ID");
  }
  // Without UIDVALIDITY the library's uid may be a best-effort lookup
  // using a sequence number. Only accept an actual APPENDUID pair.
  let uid = result?.uidValidity ? result.uid : undefined;
  if (uid === undefined) {
    const high = selected.box.uidNext - 1;
    if (high < next || high - next >= LIMITS.searchWindowUids) throw new IcloudMailError("DRAFT_CHANGED");
    const matches = await searchUids(op, {
      uid: next + ":" + high, header: { "Message-ID": input.expected.internet_message_id },
    }, next, high);
    if (matches.length !== 1) throw new IcloudMailError("DRAFT_CHANGED");
    uid = matches[0];
  }
  if (!uid || !validUid(uid) || uid < next) throw new IcloudMailError("DRAFT_CHANGED");
  const data = await record(op, selected, uid);
  if (!data.flags.has("\\seen") || data.flags.has("\\deleted") || data.flags.has("\\draft") !== draft ||
      (!draft && data.headers.fields.has("bcc"))) throw new IcloudMailError("DRAFT_CHANGED");
  const content = await canonical(op, data);
  if (semanticHash(content) !== semanticHash(input.expected)) throw new IcloudMailError("DRAFT_CHANGED");
  return { data, content };
}

async function append(op: Operation, input: AppendRequest, draft: boolean) {
  const role = draft ? "drafts" : "sent";
  const folder = await op.folder(role, true);
  const flags = draft ? ["\\Draft", "\\Seen"] : ["\\Seen"];
  if (input.mime.length > LIMITS.wireBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  const header = await parseHeaders(headerBlock(input.mime));
  if (header.headers_incomplete || header.internet_message_id !== input.expected.internet_message_id ||
      (!draft && (header.fields.has("bcc") || header.fields.has("resent-bcc") || input.expected.bcc.length))) {
    throw new IcloudMailError("MIME_UNSUPPORTED");
  }
  let attempt: Attempt | undefined;
  try {
    const saved = await op.select(folder, true, async selected => {
      const { box, validity } = selected;
      const globalLimit = op.client.capabilities.get("APPENDLIMIT");
      if ((typeof globalLimit === "number" && input.mime.length > globalLimit) ||
          (box.appendlimit !== undefined && input.mime.length > box.appendlimit)) throw new IcloudMailError("LIMIT_EXCEEDED");
      if (box.permanentFlags && flags.some(f => !box.permanentFlags!.has(f) && !box.permanentFlags!.has("\\*"))) {
        throw new IcloudMailError("PERMISSION_DENIED");
      }
      const current: Attempt = { validity, next: box.uidNext };
      const result = await op.command(client => {
        attempt = current;
        return client.append(folder.path, input.mime, flags);
      });
      if (!result || result.destination !== folder.path) throw new IcloudMailError("DRAFT_CHANGED");
      current.result = result;
      if (!result.uidValidity || !result.uid) return null;
      return readBack(op, selected, current, input, draft);
    });
    if (saved) return saved;
  } catch (error) {
    if (!attempt) throw error;
    if (error instanceof IcloudMailError && !attempt.result &&
        ["QUOTA_EXCEEDED", "PERMISSION_DENIED", "RATE_LIMITED"].includes(error.code)) throw error;
    if (attempt.result || (error instanceof IcloudMailError && error.code === "DRAFT_CHANGED")) {
      throw new IcloudMailError("DRAFT_SAVE_UNCERTAIN");
    }
    // The connection could have been lost after the literal was accepted.
    // The only allowed recovery is the bounded read-only lookup below.
  }
  try {
    await op.reconnect();
    const current = await op.folder(role, true);
    if (!attempt || current.path !== folder.path) throw new IcloudMailError("STALE_ID");
    const saved = attempt;
    return await op.select(current, false, selected => readBack(op, selected, saved, input, draft));
  } catch {
    throw new IcloudMailError("DRAFT_SAVE_UNCERTAIN", { internet_message_id: input.expected.internet_message_id });
  }
}

export async function appendDraft(op: Operation, input: AppendRequest & { revision: Revision }) {
  const { data, content } = await append(op, input, true);
  try {
    return verified(op, data, input.revision, content);
  } catch {
    throw new IcloudMailError("DRAFT_SAVE_UNCERTAIN", { known_ids: [data.id] });
  }
}

export async function appendSent(op: Operation, input: AppendRequest<SentContent>): Promise<SentCopy> {
  try {
    // A provider copy can arrive while the ledger's filing claim is being
    // committed. Observe once more before the only authorized APPEND.
    const current = await findSent(op, input.expected);
    if (current !== "missing") return current;
    await append(op, input, false);
    return "verified";
  } catch (error) {
    return error instanceof IcloudMailError && error.code === "QUOTA_EXCEEDED" ? "missing" : "unverified";
  }
}
