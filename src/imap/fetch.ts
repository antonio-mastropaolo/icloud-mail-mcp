import type { FetchMessageObject, FetchQueryObject } from "imapflow";
import { LIMITS } from "../config.js";
import type { MessageSource, ResolvedAttachment } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import { parseHeaders, parseMime, partHeaders, type DecodedHeaders } from "../mail/mime.js";
import { decodeFile, inspectParts, metadata, type PartHints, type Structure } from "../mail/parts.js";
import { clip, paginateBody, visible, type Projection } from "../mail/text.js";
import type {
  AttachmentChunk, AttachmentMeta, AttachmentRef, DownloadInput, GetMessageInput, ListAttachmentsInput,
  MessageDetail, MessageId, MessageSummary,
} from "../types.js";
import { sha256 } from "../mail/content.js";
import { fitsPage } from "./ids.js";
import type { Operation, Selection } from "./session.js";

export async function peek(op: Operation, uid: number, query: FetchQueryObject) {
  // ImapFlow compiles headers, source and bodyParts to BODY.PEEK. Never
  // request BINARY or depend on sequence numbers, even for single fetches.
  const row = await op.command(client => client.fetchOne(uid, { uid: true, ...query }, { uid: true, binary: false }));
  if (!row) throw new IcloudMailError("NOT_FOUND");
  if (row.uid !== uid) throw new IcloudMailError("STALE_ID");
  return row;
}

export function flagsOf(row: FetchMessageObject) {
  if (!row.flags) throw new IcloudMailError("MIME_UNSUPPORTED");
  return new Set([...row.flags].map(flag => flag.toLowerCase()));
}

export function publicFlags(flags: Set<string>) {
  return { read: flags.has("\\seen"), flagged: flags.has("\\flagged") };
}

// \Recent describes a session, and may differ on every new selection.
export function persistentFlags(flags: Set<string>) {
  return [...flags].filter(flag => flag !== "\\recent").sort();
}

export function internalDate(row: FetchMessageObject) {
  const date = new Date(row.internalDate ?? "");
  if (!Number.isFinite(date.getTime())) throw new IcloudMailError("MIME_UNSUPPORTED");
  return date.toISOString();
}

export const metadataQuery = {
  flags: true, internalDate: true, bodyStructure: true, size: true,
  bodyParts: [{ key: "header", start: 0, maxLength: LIMITS.headerBytes + 5 }],
};
export type RecordData = {
  row: FetchMessageObject; id: MessageId; selected: Selection; flags: Set<string>;
  headers: DecodedHeaders; structure: Structure | null;
};

async function structureOf(op: Operation, row: FetchMessageObject) {
  if (!row.bodyStructure) return null;
  const structure = inspectParts(row.bodyStructure);
  const hints: PartHints = new Map();
  for (const part of structure.parts) {
    if (!part.ambiguous && !(part.attachment && (!part.filename || part.filename.startsWith("=?")))) continue;
    // A server may omit disposition parameters from BODYSTRUCTURE. Ask
    // only for this part's MIME header, with an extra byte to detect overflow.
    const key = part.section + ".mime";
    const result = await peek(op, row.uid, { bodyParts: [{ key, start: 0, maxLength: LIMITS.headerBytes + 5 }] });
    const header = result.bodyParts?.get(key);
    if (header?.length) hints.set(part.section, await partHeaders(header));
  }
  return hints.size ? inspectParts(row.bodyStructure, hints) : structure;
}

export async function record(op: Operation, selected: Selection, uid: number, fetched?: FetchMessageObject): Promise<RecordData> {
  const row = fetched ?? await peek(op, uid, metadataQuery);
  if (!row.headers || row.uid !== uid) throw new IcloudMailError("MIME_UNSUPPORTED");
  const headers = await parseHeaders(row.headers);
  const id = op.handles.message(selected.folder.path, selected.validity, uid);
  return { row, selected, id, flags: flagsOf(row), headers, structure: await structureOf(op, row) };
}

export function requireStructure(data: RecordData) {
  if (!data.structure) throw new IcloudMailError("MIME_UNSUPPORTED");
  return data.structure;
}

export async function sourceBytes(op: Operation, row: FetchMessageObject) {
  if (row.size === undefined || row.size < 0) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (row.size > LIMITS.sourceBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  const { source } = await peek(op, row.uid, { source: true });
  if (!source || source.length !== row.size) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (source.length > LIMITS.sourceBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  return source;
}

async function projection(op: Operation, data: RecordData): Promise<Projection> {
  const text = requireStructure(data).text;
  const primary = text.find(p => p.type === "text/plain") ?? text.find(p => p.type === "text/html");
  if (!primary) return { source: "none", text: "" };
  if (primary.incomplete) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (primary.size !== null && primary.size > LIMITS.sourceBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  if (!data.row.bodyStructure?.childNodes) {
    return (await parseMime(await sourceBytes(op, data.row))).projection;
  }
  // Fetch the inline projection only. No other attachment content is needed.
  const key = primary.section;
  const mime = key + ".mime";
  const result = await peek(op, data.row.uid, {
    bodyParts: [{ key: mime, start: 0, maxLength: LIMITS.headerBytes + 5 }, key],
  });
  const headers = result.bodyParts?.get(mime);
  const content = result.bodyParts?.get(key);
  if (!headers || !content || result.binaryParts?.has(key)) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (headers.length > LIMITS.headerBytes + 4 || headers.length + content.length > LIMITS.sourceBytes) {
    throw new IcloudMailError("LIMIT_EXCEEDED");
  }
  return (await parseMime(Buffer.concat([headers, content]))).projection;
}

function fields(data: RecordData) {
  const { from, reply_to, to, cc, subject, internet_message_id, headers_incomplete } = data.headers;
  return {
    message_id: data.id, folder_id: data.selected.folder.folder_id, ...publicFlags(data.flags),
    internal_date: internalDate(data.row), from, reply_to, to, cc, subject, internet_message_id, headers_incomplete,
  };
}

export async function summary(op: Operation, data: RecordData, snippetChars: number): Promise<MessageSummary> {
  const header = fields(data);
  const sender = header.from[0];
  const name = sender?.name ? clip(sender.name, LIMITS.summaryNameChars) : null;
  const subject = clip(header.subject, LIMITS.summarySubjectChars);
  const result: MessageSummary = {
    message_id: data.id, folder_id: header.folder_id, ...publicFlags(data.flags), internal_date: header.internal_date,
    sender: sender ? { address: sender.address, name } : null, subject,
    clipped: subject !== header.subject || (!!sender && sender.name !== name),
    has_attachment: data.structure?.hasAttachment ?? null,
  };
  if (snippetChars && data.structure) {
    try {
      result.snippet = clip(visible((await projection(op, data)).text).replace(/\s+/gu, " ").trim(), snippetChars);
    } catch (error) {
      if (!(error instanceof IcloudMailError && ["LIMIT_EXCEEDED", "MIME_UNSUPPORTED"].includes(error.code))) throw error;
      result.clipped = true;
    }
  }
  return result;
}

export function files(op: Operation, data: RecordData) {
  const structure = requireStructure(data);
  return structure.files.map(part => metadata(op.handles, data.id, structure, part));
}

export async function detail(op: Operation, data: RecordData, input: GetMessageInput): Promise<MessageDetail> {
  const header = fields(data);
  return { ...header, body: paginateBody(op.handles, ["message", data.id], await projection(op, data), input, header) };
}

export async function source(op: Operation, data: RecordData): Promise<MessageSource> {
  requireStructure(data);
  const { date, references, in_reply_to } = data.headers;
  const { projection: body } = await parseMime(await sourceBytes(op, data.row));
  return { ...fields(data), date, references, in_reply_to, body: body.text, attachments: files(op, data) };
}

export function attachmentPage(op: Operation, data: RecordData, input: ListAttachmentsInput) {
  const limit = input.limit ?? LIMITS.pageDefault;
  const inline = input.include_inline ?? false;
  const structure = requireStructure(data);
  const page = op.handles.continuation<number>(["parts", data.id, structure.fingerprint, limit, inline]);
  const all = structure.files.filter(part => inline || !part.inline);
  const items: AttachmentMeta[] = [];
  let index = input.cursor ? page.load(input.cursor) : 0;
  while (index < all.length && items.length < limit) {
    const item = metadata(op.handles, data.id, structure, all[index]!);
    if (!fitsPage(items, item)) break;
    items.push(item);
    index++;
  }
  return { items, next_cursor: index < all.length ? page.save(index) : null };
}

async function selectedFile(op: Operation, ref: AttachmentRef) {
  const handle = op.handles.resolvePart(ref.message_id, ref.attachment_id);
  return op.withMessage(ref.message_id, false, async (_, uid) => {
    const row = await peek(op, uid, { bodyStructure: true, size: true });
    const structure = await structureOf(op, row);
    const part = structure?.files.find(p => p.section === handle.section);
    if (!structure || !part || structure.fingerprint !== handle.fingerprint) throw new IcloudMailError("STALE_ID");
    if (part.size !== null && part.size > LIMITS.literalBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
    const result = await peek(op, uid, { bodyParts: [part.section] });
    const encoded = result.bodyParts?.get(part.section);
    if (!encoded || result.binaryParts?.has(part.section)) throw new IcloudMailError("MIME_UNSUPPORTED");
    const bytes = await decodeFile(part, encoded);
    op.handles.resolvePart(ref.message_id, ref.attachment_id);
    return { bytes, part, expires: handle.expires, digest: sha256(bytes) };
  });
}

export async function readFile(op: Operation, ref: AttachmentRef): Promise<ResolvedAttachment> {
  const { bytes, part, digest } = await selectedFile(op, ref);
  if (!part.filename || part.incomplete) throw new IcloudMailError("MIME_UNSUPPORTED");
  return {
    origin: ref, filename: part.filename, content_type: part.type, size_bytes: bytes.length, sha256: digest, bytes,
  };
}

export async function download(op: Operation, input: DownloadInput): Promise<AttachmentChunk> {
  const { message_id, attachment_id } = input;
  const max = input.max_bytes ?? LIMITS.chunkDefaultBytes;
  const { bytes, expires, digest } = await selectedFile(op, input);
  const page = op.handles.continuation<number>(["download", message_id, attachment_id, max, digest]);
  const offset = input.cursor ? page.load(input.cursor) : 0;
  const chunk = bytes.subarray(offset, offset + max);
  const end = offset + chunk.length;
  return {
    message_id, attachment_id, offset_bytes: offset, length_bytes: chunk.length, data_base64: chunk.toString("base64"),
    next_cursor: end < bytes.length ? page.save(end, expires) : null,
    sha256: end < bytes.length ? null : digest,
  };
}

export { fields, projection };
