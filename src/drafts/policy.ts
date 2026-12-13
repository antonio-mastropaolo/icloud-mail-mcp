import { safeFilename, sha256 } from "../mail/content.js";
import { LIMITS, type Config } from "../config.js";
import type { DraftContent, FrozenMessage, ResolvedAttachment } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import type { Recipients } from "../types.js";

export function envelopeHash(envelope: FrozenMessage["envelope"]): string {
  return sha256(JSON.stringify([envelope.from, envelope.to]));
}

export function validText(text: string, max: number): boolean {
  return text.length <= max * 2 && !text.includes("\0") && !/\p{Cs}/u.test(text) && [...text].length <= max;
}

export function validSubject(text: string): boolean {
  return validText(text, LIMITS.subjectChars) && !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text);
}

const atom = /^[a-zA-Z0-9!#$%&'*+/=?^_\x60{|}~-]+$/;
const label = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
export function validAddress(address: string): boolean {
  if (address.length > LIMITS.addressChars) return false;
  const parts = address.split("@");
  const local = parts[0];
  const domain = parts[1];
  return parts.length === 2 && !!local && !!domain && local.length <= 64 &&
    local.split(".").every(part => atom.test(part)) && domain.includes(".") &&
    domain.split(".").every(part => label.test(part));
}

export function mailbox(address: string): string {
  if (!validAddress(address)) throw new IcloudMailError("INVALID_ARGUMENT");
  const at = address.indexOf("@");
  return address.slice(0, at) + address.slice(at).toLowerCase();
}

export function recipients(input: Partial<Recipients>): Recipients {
  const { to = [], cc = [], bcc = [] } = input;
  const all = [...to, ...cc, ...bcc];
  if (all.length > LIMITS.recipients || new Set(all.map(a => a.toLowerCase())).size !== all.length) {
    throw new IcloudMailError("INVALID_ARGUMENT");
  }
  return { to: to.map(mailbox), cc: cc.map(mailbox), bcc: bcc.map(mailbox) };
}

export function validLink(id: string | null): id is string {
  if (!id || id.length > 998 || !id.startsWith("<") || !id.endsWith(">")) return false;
  const parts = id.slice(1, -1).split("@");
  return parts.length === 2 && parts.every(part => part.split(".").every(s => atom.test(s)));
}

export function checkFiles(files: ResolvedAttachment[]): void {
  let size = 0;
  if (files.length > LIMITS.attachmentCount) throw new IcloudMailError("LIMIT_EXCEEDED");
  for (const file of files) {
    const { filename, content_type, bytes } = file;
    size += bytes.length;
    if (bytes.length > LIMITS.attachmentBytes || size > LIMITS.combinedAttachmentBytes) {
      throw new IcloudMailError("LIMIT_EXCEEDED");
    }
    if (!safeFilename(filename) ||
        !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i.test(content_type) ||
        /^(?:multipart|message)\//i.test(content_type) || file.size_bytes !== bytes.length ||
        sha256(bytes) !== file.sha256) {
      throw new IcloudMailError("MIME_UNSUPPORTED");
    }
  }
}

export function checkContent(c: DraftContent): void {
  const clean = recipients(c);
  if (!validAddress(c.from) || !validSubject(c.subject) || !validText(c.body, LIMITS.draftBodyChars) ||
      (c.in_reply_to !== null && !validLink(c.in_reply_to)) || !c.references.every(validLink) ||
      !validLink(c.internet_message_id) || !Number.isFinite(Date.parse(c.date)) ||
      [...c.to, ...c.cc, ...c.bcc].join(",") !== [...clean.to, ...clean.cc, ...clean.bcc].join(",") ||
      !(c.subject.trim() || c.body.trim() || c.to.length || c.cc.length || c.bcc.length || c.attachments.length)) {
    throw new IcloudMailError("INVALID_ARGUMENT");
  }
  checkFiles(c.attachments);
}

export function senderAllowed(config: Config): boolean {
  const { email } = config.requireAccount();
  // Synthetic identities are usable only against explicitly configured loopback SMTP.
  return validAddress(email) && (email.toLowerCase().endsWith("@icloud.com") ||
    (["127.0.0.1", "::1"].includes(config.smtp.host) && email.endsWith("@icloud.example")));
}

export function checkSend(c: DraftContent, config: Config): void {
  if (c.from !== config.requireAccount().email || !senderAllowed(config) || !c.subject.trim() ||
      !c.body.trim() || !(c.to.length || c.cc.length || c.bcc.length)) {
    throw new IcloudMailError("SEND_BLOCKED");
  }
  checkContent(c);
}
