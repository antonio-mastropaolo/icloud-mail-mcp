import type { MessageStructureObject } from "imapflow";
import { LIMITS } from "../config.js";
import { IcloudMailError } from "../errors.js";
import { safeFilename, sha256 } from "./content.js";
import { type Handles } from "../imap/ids.js";
import type { AttachmentMeta, MessageId } from "../types.js";
import { parseMime, type partHeaders } from "./mime.js";
import { visible } from "./text.js";

export type Part = {
  section: string;
  type: string;
  filename: string | null;
  encoding: string;
  size: number | null;
  inline: boolean;
  attachment: boolean;
  incomplete: boolean;
  ambiguous: boolean;
};

export type PartHints = Map<string, Awaited<ReturnType<typeof partHeaders>>>;

export function inspectParts(root: MessageStructureObject, hints?: PartHints) {
  let count = 0;
  let editable = true;
  const parts: Part[] = [];
  function visit(node: MessageStructureObject, section: string, depth: number, embedded: boolean) {
    if (++count > LIMITS.mimeParts || depth > LIMITS.mimeDepth) throw new IcloudMailError("LIMIT_EXCEEDED");
    const type = node.type.toLowerCase();
    const multi = type.startsWith("multipart/");
    const hint = hints?.get(section || "1");
    const disposition = hint?.disposition || node.disposition?.toLowerCase();
    if (multi && (type !== "multipart/mixed" || depth !== 1 || disposition)) editable = false;
    if (!multi && !embedded) {
      const filename = hint?.filename ?? node.dispositionParameters?.filename ?? node.parameters?.name ?? null;
      const inline = disposition === "inline";
      const attachment = disposition === "attachment" || (!!filename && !inline);
      const encoding = node.encoding?.toLowerCase() ?? "7bit";
      const size = typeof node.size === "number" && Number.isSafeInteger(node.size) && node.size >= 0 ? node.size : null;
      const incomplete = (!!hint && hint.type !== type) || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(type) ||
        !["7bit", "8bit", "binary", "base64", "quoted-printable"].includes(encoding) ||
        (!!filename && !safeFilename(filename)) || (!!disposition && !["inline", "attachment"].includes(disposition));
      const ambiguous = !attachment && !inline && (incomplete || (!hint && !filename && !type.startsWith("text/")));
      if (incomplete || inline || (attachment ? !filename || type.startsWith("message/") : type !== "text/plain")) editable = false;
      parts.push({ section: section || "1", type, filename, size, inline, attachment, incomplete, encoding, ambiguous });
    }
    if (multi && !node.childNodes?.length) throw new IcloudMailError("MIME_UNSUPPORTED");
    node.childNodes?.forEach((child, index) => visit(child,
      (section ? section + "." : "") + (index + 1), depth + 1, embedded || !multi));
  }
  visit(root, "", 1, false);
  const files = parts.filter(part => part.attachment ||
    (part.inline && (!!part.filename || !["text/plain", "text/html"].includes(part.type))));
  const text = parts.filter(part => !part.attachment && !part.filename && ["text/plain", "text/html"].includes(part.type));
  return {
    parts, files, text, editable: editable && text.length <= 1,
    hasAttachment: parts.some(part => part.attachment) ? true : parts.some(part => part.ambiguous) ? null : false,
    fingerprint: sha256(JSON.stringify(parts)),
  };
}
export type Structure = ReturnType<typeof inspectParts>;

export function metadata(handles: Handles, message: MessageId, structure: Structure, part: Part): AttachmentMeta {
  return {
    attachment_id: handles.part(message, part.section, structure.fingerprint),
    filename: part.filename === null ? null : visible(part.filename), content_type: visible(part.type),
    // BODYSTRUCTURE sizes count transfer-encoded octets, not decoded file bytes.
    size_bytes: ["7bit", "8bit", "binary"].includes(part.encoding) ? part.size : null,
    inline: part.inline, metadata_incomplete: part.incomplete,
  };
}

export async function decodeFile(part: Part, encoded: Buffer) {
  if (part.incomplete) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (part.size !== null && part.size !== encoded.length) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (part.encoding === "base64") {
    const value = encoded.toString("latin1").replace(/[ \t\r\n]/g, "");
    if (value.length > Math.ceil(LIMITS.attachmentBytes / 3) * 4) throw new IcloudMailError("LIMIT_EXCEEDED");
    if (!/^[a-z0-9+/]*={0,2}$/i.test(value) || value.length % 4 !== 0) throw new IcloudMailError("MIME_UNSUPPORTED");
    const bytes = Buffer.from(value, "base64");
    if (bytes.length > LIMITS.attachmentBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
    return bytes;
  }
  if (part.encoding === "quoted-printable") {
    const header = Buffer.from("Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n");
    const file = (await parseMime(Buffer.concat([header, encoded]), true)).files[0];
    if (!file) throw new IcloudMailError("MIME_UNSUPPORTED");
    return file.bytes;
  }
  if (encoded.length > LIMITS.attachmentBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  return encoded;
}
