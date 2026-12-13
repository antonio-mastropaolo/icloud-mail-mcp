import { z } from "zod";
import { LIMITS } from "../config.js";
import { defineTool, TOOL_ANNOTATIONS, type ToolDefinition } from "../contracts.js";
import { options } from "../approval.js";
import { compose, forward, reply } from "../drafts/compose.js";
import { body, detail, draftKey, draftPage, fields, mailboxes, messageKey, saved } from "../drafts/schemas.js";
import { dispose, get, readStatus, save, update } from "../drafts/service.js";
import { handleSchema, type DraftPatch } from "../types.js";

export const draftTools: ToolDefinition[] = [
  defineTool({
    name: "create_draft", title: "Save a draft",
    description: "Save and verify a plain-text draft. Use bare addresses and only selected mailbox attachment references. Omitted fields are empty. This tool never sends.",
    annotations: TOOL_ANNOTATIONS.create_draft,
    inputSchema: fields.partial(), outputSchema: saved,
    handler: async (input, ctx) => save(ctx, await compose(input, ctx)),
  }),
  defineTool({
    name: "update_draft", title: "Save a new draft revision",
    description: "Replace specified fields on a tracked current draft. Arrays replace entire lists. Keep the superseded copy in Drafts. Use delete_draft separately for approved cleanup.",
    annotations: TOOL_ANNOTATIONS.update_draft,
    inputSchema: z.strictObject({
      ...draftKey, patch: fields.partial().refine(value => Object.keys(value).length > 0),
    }),
    outputSchema: saved.extend({
      previous_draft_id: draftKey.draft_id, changed_fields: z.array(fields.keyof()).min(1),
    }),
    handler: (input, ctx) => update({ ...input, patch: input.patch as DraftPatch }, ctx),
  }),
  defineTool({
    name: "list_drafts", title: "List drafts",
    description: "List live drafts, revisions and submission status, newest UID first. Use next_cursor with the same options to continue.",
    annotations: TOOL_ANNOTATIONS.list_drafts,
    inputSchema: z.strictObject({
      limit: z.int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
      cursor: handleSchema("cursor").optional(),
      snippet_chars: z.int().min(0).max(LIMITS.snippetMaxChars).default(LIMITS.snippetDefaultChars),
    }),
    outputSchema: draftPage,
    async handler(input, ctx) {
      const page = await ctx.store.listDrafts(input, options(ctx));
      const items = await Promise.all(page.items.map(async ({ ref, message }) =>
        ({ ...message, ...await readStatus(ref, ctx) })));
      return { items, next_cursor: page.next_cursor };
    },
  }),
  defineTool({
    name: "get_draft", title: "Read a draft",
    description: "Read a live draft including private Bcc, attachment metadata, revision, submission status and a page of plain text.",
    annotations: TOOL_ANNOTATIONS.get_draft,
    inputSchema: z.strictObject({
      draft_id: draftKey.draft_id, max_chars: z.int().min(1).max(LIMITS.readMaxChars).default(LIMITS.readDefaultChars),
      body_cursor: handleSchema("cursor").optional(),
    }),
    outputSchema: detail, handler: get,
  }),
  defineTool({
    name: "delete_draft", title: "Move a draft to Trash",
    description: "Request human approval to move this exact revision to Trash. Mail retention policies may permanently remove it later.",
    annotations: TOOL_ANNOTATIONS.delete_draft,
    inputSchema: z.strictObject(draftKey),
    outputSchema: z.strictObject({
      ...draftKey, old_message_id: handleSchema("message"), old_folder_id: handleSchema("folder"),
      new_message_id: handleSchema("message"), new_folder_id: handleSchema("folder"),
    }),
    handler: dispose,
  }),
  defineTool({
    name: "reply_as_draft", title: "Save a reply draft",
    description: "Save a linked reply to Reply-To or From. Explicit reply_all adds other To and Cc recipients. Optional quote includes complete text. No inherited files or Bcc.",
    annotations: TOOL_ANNOTATIONS.reply_as_draft,
    inputSchema: z.strictObject({
      ...messageKey, body: body.refine(text => !!text.trim()),
      reply_all: z.boolean().default(false), quote: z.boolean().default(false),
    }),
    outputSchema: saved,
    async handler(input, ctx) {
      const { content, warnings } = await reply(input, ctx);
      return save(ctx, content, warnings);
    },
  }),
  defineTool({
    name: "forward_as_draft", title: "Save a forward draft",
    description: "Save a plain-text forward to explicit recipients. Include only selected attachment IDs from this message. No files are included by default.",
    annotations: TOOL_ANNOTATIONS.forward_as_draft,
    inputSchema: z.strictObject({
      ...messageKey, to: mailboxes.min(1), cc: mailboxes.default([]), bcc: mailboxes.default([]),
      note: body.default(""), attachment_ids: z.array(handleSchema("attachment")).max(LIMITS.attachmentCount).default([]),
    }),
    outputSchema: saved,
    async handler(input, ctx) {
      const { content, warnings } = await forward(input, ctx);
      return save(ctx, content, warnings);
    },
  }),
];
