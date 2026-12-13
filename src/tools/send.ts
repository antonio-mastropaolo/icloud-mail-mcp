import { z } from "zod";
import { defineTool, TOOL_ANNOTATIONS, type ToolDefinition } from "../contracts.js";
import { attachmentRef, body, draftKey, mailboxes, subject } from "../drafts/schemas.js";
import { send } from "../drafts/send.js";
import { handleSchema, type SendInput } from "../types.js";

const token = handleSchema("confirmation");
const warnings = z.array(z.string());
const review = z.strictObject({
  from: z.string(), to: mailboxes, cc: mailboxes, bcc: mailboxes, subject, body,
  in_reply_to: z.string().nullable(), warnings, partial_acceptance_possible: z.literal(true),
  attachments: z.array(z.strictObject({
    filename: z.string(), content_type: z.string(), size_bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), origin: attachmentRef,
  })),
});
const awaiting = {
  sent: z.literal(false), preview: review, confirmation_token: token, expires_at: z.iso.datetime(),
};
const receipt = {
  smtp_accepted: z.literal(true), internet_message_id: z.string(), accepted_at: z.iso.datetime(),
  accepted_count: z.int().positive(), rejected_count: z.int().nonnegative(),
  already_accepted: z.boolean(), sent_copy: z.enum(["verified", "missing", "unverified"]),
  draft_retained: z.literal(true), warnings, rejected_recipients: mailboxes.optional(),
};
const previewResult = z.strictObject({ ...draftKey, state: z.literal("awaiting_confirmation"), ...awaiting });
const acceptedResult = z.strictObject({ ...draftKey, state: z.enum(["smtp_accepted", "smtp_partial"]), ...receipt });

// The frozen SDK contract requires an object root. Enforce the disjoint
// preview and receipt shapes at validation time as well.
export const sendTools: ToolDefinition[] = [
  defineTool({
    name: "send_draft", title: "Preview or approve sending a draft",
    description: "Requires owner opt-in and an authenticated SMTP probe. Preview a tracked revision, then confirm within five minutes with its token and exact subject. A separate human approval form is required. SMTP acceptance may be partial. Never retry an uncertain send.",
    annotations: TOOL_ANNOTATIONS.send_draft,
    inputSchema: z.strictObject({
      ...draftKey, action: z.enum(["preview", "confirm"]).default("preview"),
      confirmation_token: token.optional(), confirm_subject: subject.optional(),
    }).refine(input => input.action === "confirm"
      ? input.confirmation_token !== undefined && input.confirm_subject !== undefined
      : input.confirmation_token === undefined && input.confirm_subject === undefined),
    outputSchema: z.strictObject({ ...awaiting, ...receipt }).partial().extend({
      ...draftKey, state: z.enum(["awaiting_confirmation", "smtp_accepted", "smtp_partial"]),
    }).refine(data => (data.state === "awaiting_confirmation" ? previewResult : acceptedResult).safeParse(data).success),
    handler: (input, ctx) => send(input as SendInput, ctx),
  }),
];
