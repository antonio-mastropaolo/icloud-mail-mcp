import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import { encodeWord } from "nodemailer/lib/mime-funcs";
import { LIMITS } from "../config.js";
import type { DraftContent, MessageSource, ResolvedAttachment, ToolContext } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import type { AttachmentRef, DraftInput, ForwardInput, ReplyInput } from "../types.js";
import { options } from "../approval.js";
import { normalize, sha256 } from "../mail/content.js";
import { checkContent, checkFiles, mailbox, recipients, validLink } from "./policy.js";

type Linkage = Pick<DraftContent, "in_reply_to" | "references">;

async function resolveFiles(refs: AttachmentRef[], ctx: ToolContext): Promise<ResolvedAttachment[]> {
  if (refs.length > LIMITS.attachmentCount || new Set(refs.map(r => r.attachment_id)).size !== refs.length) {
    throw new IcloudMailError("INVALID_ARGUMENT");
  }
  const files: ResolvedAttachment[] = [];
  for (const ref of refs) {
    const file = await ctx.store.readAttachment(ref, options(ctx));
    if (file.origin.message_id !== ref.message_id || file.origin.attachment_id !== ref.attachment_id) {
      throw new IcloudMailError("STALE_ID");
    }
    files.push({ ...file, bytes: Buffer.from(file.bytes), size_bytes: file.bytes.length, sha256: sha256(file.bytes) });
  }
  checkFiles(files);
  return files;
}

export async function compose(
  input: DraftInput, ctx: ToolContext, link?: Linkage, original?: DraftContent,
): Promise<DraftContent> {
  const addresses = recipients({ ...original, ...input });
  const attachments = input.attachments === undefined
    ? original?.attachments ?? [] : await resolveFiles(input.attachments, ctx);
  const c: DraftContent = {
    from: ctx.config.requireAccount().email, ...addresses,
    subject: input.subject ?? original?.subject ?? "",
    body: normalize(input.body ?? original?.body ?? ""),
    internet_message_id: `<${randomUUID()}@icloud-mail-mcp.invalid>`,
    date: new Date(Math.floor(ctx.now() / 1000) * 1000).toISOString(),
    in_reply_to: link?.in_reply_to ?? null, references: link?.references ?? [],
    attachments,
  };
  checkContent(c);
  return c;
}

export async function buildMime(c: DraftContent, privateDraft: boolean): Promise<Buffer> {
  checkContent(c);
  const address = (value: string) => ({ address: value });
  const node = new MailComposer({
    from: address(c.from), to: c.to.map(address), cc: c.cc.map(address),
    bcc: privateDraft ? c.bcc.map(address) : undefined,
    messageId: c.internet_message_id, date: new Date(c.date),
    inReplyTo: c.in_reply_to ?? undefined, references: c.references,
    // Base64 avoids an extra decoded newline on the last line of the body.
    text: {
      content: Buffer.from(normalize(c.body).replaceAll("\n", "\r\n")),
      contentTransferEncoding: "base64", contentType: "text/plain; charset=utf-8",
    },
    attachments: c.attachments.map(file => ({
      filename: file.filename, contentType: file.content_type, content: file.bytes,
      contentDisposition: "attachment", contentTransferEncoding: "base64",
    })),
    newline: "win", disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  node.keepBcc = privateDraft;
  // Encode even ASCII subjects to preserve leading whitespace and literal
  // RFC 2047-looking text through a parser's unfolding and decoding.
  if (c.subject) node.setHeader("Subject", { prepared: true, foldLines: true, value: encodeWord(c.subject, "B", 60) });
  const mime = await node.build().catch(() => { throw new IcloudMailError("MIME_UNSUPPORTED"); });
  const headerEnd = mime.indexOf("\r\n\r\n");
  if (headerEnd < 1) throw new IcloudMailError("MIME_UNSUPPORTED");
  if (mime.length > LIMITS.wireBytes || headerEnd > LIMITS.headerBytes) {
    throw new IcloudMailError("LIMIT_EXCEEDED");
  }
  return mime;
}

function ensureSource(source: MessageSource) {
  if (source.headers_incomplete) throw new IcloudMailError("MIME_UNSUPPORTED");
}

export async function reply(input: ReplyInput, ctx: ToolContext) {
  if (!input.body.trim()) throw new IcloudMailError("INVALID_ARGUMENT");
  const source = await ctx.store.fetchSource(input.message_id, options(ctx));
  ensureSource(source);
  const targets = source.reply_to.length ? source.reply_to : source.from;
  if (targets.length !== 1 || !targets[0]) throw new IcloudMailError("MIME_UNSUPPORTED");
  const target = mailbox(targets[0].address);
  const warnings: string[] = [];
  if (source.reply_to.length && (source.from.length !== 1 ||
      source.from[0]?.address.toLowerCase() !== target.toLowerCase())) {
    warnings.push("Reply-To differs from From. Verify the reply recipient.");
  }
  const cc: string[] = [];
  if (input.reply_all) {
    const seen = new Set([target.toLowerCase(), ctx.config.requireAccount().email.toLowerCase()]);
    for (const item of [...source.to, ...source.cc]) {
      const value = mailbox(item.address);
      if (!seen.has(value.toLowerCase())) cc.push(value);
      seen.add(value.toLowerCase());
    }
  }
  const parent = validLink(source.internet_message_id) ? source.internet_message_id : null;
  const chain = source.references.length ? source.references : source.in_reply_to ? [source.in_reply_to] : [];
  if (!parent || !chain.every(validLink)) warnings.push("Some message IDs are missing or invalid. Threading may be incomplete.");
  const references = [...new Set(chain.filter(validLink).filter(id => id !== parent))];
  if (parent) references.push(parent);
  const subject = /^\s*re\s*:/i.test(source.subject) ? source.subject : "Re: " + source.subject;
  const quote = input.quote ? "\n\n" + normalize(source.body).split("\n").map(line => "> " + line).join("\n") : "";
  const content = await compose({ to: [target], cc, subject, body: input.body + quote }, ctx,
    { in_reply_to: parent, references });
  return { content, warnings };
}

export async function forward(input: ForwardInput, ctx: ToolContext) {
  if (!input.to.length) throw new IcloudMailError("INVALID_ARGUMENT");
  const source = await ctx.store.fetchSource(input.message_id, options(ctx));
  ensureSource(source);
  if (!source.from.length) throw new IcloudMailError("MIME_UNSUPPORTED");
  const selected = input.attachment_ids ?? [];
  const attachments = selected.map(attachment_id => {
    const part = source.attachments.find(file => file.attachment_id === attachment_id);
    if (!part) throw new IcloudMailError("STALE_ID");
    if (part.metadata_incomplete) throw new IcloudMailError("MIME_UNSUPPORTED");
    return { message_id: input.message_id, attachment_id };
  });
  const subject = /^\s*fwd\s*:/i.test(source.subject) ? source.subject : "Fwd: " + source.subject;
  const body = [
    ...(input.note ? [input.note, ""] : []), "---------- Forwarded message ----------",
    "From: " + source.from.map(a => mailbox(a.address)).join(", "),
    "Date: " + (source.date ?? source.internal_date), "Subject: " + source.subject, "", source.body,
  ].join("\n");
  const content = await compose({ to: input.to, cc: input.cc, bcc: input.bcc, subject, body, attachments }, ctx);
  const omitted = source.attachments.length - selected.length;
  return { content, warnings: omitted ? [`Omitted ${omitted} unselected attachment(s).`] : [] };
}
