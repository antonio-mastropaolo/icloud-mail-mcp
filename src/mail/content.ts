import { createHash } from "node:crypto";
import type { DraftContent, ResolvedAttachment } from "../contracts.js";

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function safeFilename(name: string) {
  return !!name && name === name.trim() && name !== "." && name !== ".." && Buffer.byteLength(name) <= 255 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\/:<>|"?*]/u.test(name);
}

export function attachmentFields(files: ResolvedAttachment[]) {
  return files.map(f => [f.filename, f.content_type, f.bytes.length, sha256(f.bytes)]);
}

// The IMAP read-back and the ledger must agree on revision identity. Session
// handles change on restart, so bind to actual decoded file bytes instead.
export function semanticHash(c: DraftContent): string {
  return sha256(JSON.stringify([
    1, c.from, c.to, c.cc, c.bcc, c.subject, normalize(c.body), c.date,
    c.internet_message_id, c.in_reply_to, c.references, attachmentFields(c.attachments),
  ]));
}
