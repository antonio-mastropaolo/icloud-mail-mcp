import { z } from "zod";
import { LIMITS } from "../config.js";
import { handleSchema } from "../types.js";
import { validAddress, validSubject, validText } from "./policy.js";

export const draftKey = { draft_id: handleSchema("draft"), revision: handleSchema("revision") };
export const messageKey = { message_id: handleSchema("message") };
export const attachmentRef = z.strictObject({ ...messageKey, attachment_id: handleSchema("attachment") });
export const mailboxes = z.array(z.string().max(LIMITS.addressChars).refine(validAddress)).max(LIMITS.recipients);
export const subject = z.string().refine(validSubject);
export const body = z.string().refine(s => validText(s, LIMITS.draftBodyChars));
export const fields = z.strictObject({
  to: mailboxes, cc: mailboxes, bcc: mailboxes, subject, body,
  attachments: z.array(attachmentRef).max(LIMITS.attachmentCount),
});

const address = z.strictObject({ name: z.string().nullable(), address: z.string() });
const addresses = z.array(address);
const cursor = handleSchema("cursor").nullable();
const common = {
  ...draftKey, ...messageKey, folder_id: handleSchema("folder"), subject: z.string(),
  read: z.boolean(), flagged: z.boolean(), internal_date: z.iso.datetime(),
  revision_state: z.enum(["current", "superseded", "untracked", "blocked"]),
  submission: z.enum(["unattempted", "in_progress", "accepted", "partial", "rejected", "uncertain", "unknown"]),
};
export const draftPage = z.strictObject({
  items: z.array(z.strictObject({
    ...common, sender: address.nullable(), clipped: z.boolean(),
    has_attachment: z.boolean().nullable(), snippet: z.string().optional(),
  })), next_cursor: cursor,
});
export const detail = z.strictObject({
  ...common, from: addresses, reply_to: addresses, to: addresses, cc: addresses, bcc: addresses,
  headers_incomplete: z.boolean(), internet_message_id: z.string().nullable(),
  body: z.strictObject({
    text: z.string(), source: z.enum(["plain", "html", "none"]), offset_chars: z.int().nonnegative(),
    truncated: z.boolean(), next_body_cursor: cursor,
  }),
  attachments: z.array(z.strictObject({
    attachment_id: handleSchema("attachment"), filename: z.string().nullable(), content_type: z.string(),
    size_bytes: z.int().nonnegative().nullable(), inline: z.boolean(), metadata_incomplete: z.boolean(),
  })),
});
export const saved = z.strictObject({
  draft: detail, verified: z.literal(true), sent: z.literal(false), warnings: z.array(z.string()),
});
