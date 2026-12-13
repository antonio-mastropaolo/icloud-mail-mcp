import { MailParser, simpleParser, type AddressObject, type ParsedMail, type StructuredHeader } from "mailparser";
import { LIMITS } from "../config.js";
import { IcloudMailError } from "../errors.js";
import type { MailAddress } from "../types.js";
import { project, visible, type Projection } from "./text.js";
import { internetIds } from "./threads.js";

const parserOptions = {
  maxHeadSize: LIMITS.headerBytes, maxChildNodes: LIMITS.mimeParts,
  skipImageLinks: true, skipHtmlToText: true, skipTextLinks: true, skipTextToHtml: true,
  ignoreEmbedded: true, keepDeliveryStatus: true, checksumAlgo: false,
} as const;

export function headerBlock(source: Buffer) {
  const end = source.subarray(0, LIMITS.headerBytes + 4).toString("latin1").search(/\r?\n\r?\n/);
  if (end < 0 || end > LIMITS.headerBytes) {
    throw new IcloudMailError(source.length > LIMITS.headerBytes ? "LIMIT_EXCEEDED" : "MIME_UNSUPPORTED");
  }
  return Buffer.concat([source.subarray(0, end), Buffer.from("\r\n\r\n")]);
}

const singletons = new Set(["from", "reply-to", "to", "cc", "bcc", "subject", "message-id", "date",
  "references", "in-reply-to", "content-type", "content-transfer-encoding", "content-disposition"]);

function decoded(mail: ParsedMail) {
  let incomplete = false;
  const fields = new Map<string, string>();
  for (const { key, line } of mail.headerLines) {
    if (singletons.has(key) && fields.has(key)) incomplete = true;
    const value = line.slice(line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim();
    fields.set(key, value);
  }
  const addresses = (key: string, group?: AddressObject | AddressObject[]): MailAddress[] => {
    const result: MailAddress[] = [];
    for (const list of !group ? [] : Array.isArray(group) ? group : [group]) {
      for (const item of list.value) {
        if (item.group) incomplete = true;
        for (const member of item.group ?? [item]) {
          if (!member.address || !member.address.includes("@") || /[\p{Cc}\p{Bidi_Control}]/u.test(member.address)) {
            incomplete = true;
            continue;
          }
          result.push({ name: member.name ? visible(member.name) : null, address: member.address });
        }
      }
    }
    if (fields.get(key) && !result.length) incomplete = true;
    return result;
  };
  const from = addresses("from", mail.from);
  const reply_to = addresses("reply-to", mail.replyTo);
  const to = addresses("to", mail.to);
  const cc = addresses("cc", mail.cc);
  const bcc = addresses("bcc", mail.bcc);
  const id = fields.get("message-id") ?? "";
  const reply = fields.get("in-reply-to") ?? "";
  const references = internetIds(fields.get("references") ?? "");
  if (/[\p{Cc}\p{Bidi_Control}]/u.test(mail.subject ?? "")) incomplete = true;
  return {
    from, reply_to, to, cc, bcc, subject: visible(mail.subject ?? ""), headers_incomplete: incomplete,
    date: mail.date instanceof Date && Number.isFinite(mail.date.getTime()) ? mail.date.toISOString() : null,
    internet_message_id: internetIds(id)[0] === id ? id : null,
    in_reply_to: internetIds(reply)[0] ?? null, references, fields,
  };
}
export type DecodedHeaders = ReturnType<typeof decoded>;

export async function parseHeaders(bytes: Buffer): Promise<DecodedHeaders> {
  if (bytes.length > LIMITS.headerBytes + 4) throw new IcloudMailError("LIMIT_EXCEEDED");
  try {
    return decoded(await simpleParser(headerBlock(bytes), { ...parserOptions, keepCidLinks: true }));
  } catch (error) {
    if (error instanceof IcloudMailError) throw error;
    throw new IcloudMailError("MIME_UNSUPPORTED");
  }
}

export async function partHeaders(bytes: Buffer) {
  if (bytes.length > LIMITS.headerBytes + 4) throw new IcloudMailError("LIMIT_EXCEEDED");
  try {
    const mail = await simpleParser(headerBlock(bytes), { ...parserOptions, keepCidLinks: true });
    const type = mail.headers.get("content-type") as StructuredHeader | undefined;
    const disposition = mail.headers.get("content-disposition") as StructuredHeader | undefined;
    if (!type?.value || !type.params || (disposition && !disposition.params)) return null;
    return {
      type: type.value.toLowerCase(), disposition: disposition?.value.toLowerCase() ?? "",
      filename: mail.attachments[0]?.filename ?? disposition?.params.filename ?? type.params.name ?? null,
    };
  } catch {
    return null;
  }
}

export type DecodedFile = { section: string; filename: string | null; type: string; bytes: Buffer };
type ParsedContent = { projection: Projection; files: DecodedFile[]; hasHtml: boolean };

// Files are streamed and drained before releasing the parser. Only explicitly
// requested bytes or files required for a verified read-back are retained.
export async function parseMime(source: Buffer, collectFiles = false): Promise<ParsedContent> {
  if (source.length > LIMITS.sourceBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  headerBlock(source);
  const parser = new MailParser(parserOptions);
  const files: DecodedFile[] = [];
  let text: string | undefined;
  let html: string | undefined;
  let total = 0;
  let overflow = false;
  try {
    await new Promise<void>((resolve, reject) => {
      parser.on("error", reject);
      parser.once("end", resolve);
      parser.on("data", item => {
        if (item.type === "text") {
          text = item.text;
          html = item.html;
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        item.content.once("error", error => {
          item.release?.();
          reject(error);
        });
        item.content.on("data", (chunk: Buffer) => {
          if (!collectFiles) return;
          size += chunk.length;
          total += chunk.length;
          if (size > LIMITS.attachmentBytes || total > LIMITS.combinedAttachmentBytes ||
              files.length >= LIMITS.attachmentCount) overflow = true;
          if (!overflow) chunks.push(chunk);
        });
        item.content.once("end", () => {
          if (collectFiles && !overflow) {
            // MailParser may infer a more specific type from the extension
            // for octet-stream files. Verification uses the actual header.
            const declared = item.headers.get("content-type") as StructuredHeader | undefined;
            files.push({
              section: item.partId || "1", filename: item.filename ?? null,
              type: (declared?.value ?? item.contentType).toLowerCase(), bytes: Buffer.concat(chunks, size),
            });
          }
          item.release?.();
        });
      });
      parser.end(source);
    });
    if (overflow) throw new IcloudMailError("LIMIT_EXCEEDED");
    return { projection: project(text, html), hasHtml: html !== undefined, files };
  } catch (error) {
    parser.destroy();
    if (error instanceof IcloudMailError) throw error;
    throw new IcloudMailError("MIME_UNSUPPORTED");
  }
}
