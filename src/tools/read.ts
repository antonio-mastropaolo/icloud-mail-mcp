import { z } from "zod";
import { LIMITS } from "../config.js";
import { defineTool, TOOL_ANNOTATIONS, type ToolDefinition } from "../contracts.js";
import { options } from "../approval.js";
import { senderAllowed } from "../drafts/policy.js";
import { handleSchema } from "../types.js";

const folder = handleSchema("folder");
const message = { message_id: handleSchema("message") };
const part = { attachment_id: handleSchema("attachment") };
const cursor = handleSchema("cursor");
const page = {
  limit: z.int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
  cursor: cursor.optional(),
};
const brief = {
  snippet_chars: z.int().min(0).max(LIMITS.snippetMaxChars).default(LIMITS.snippetDefaultChars),
};
const next = { next_cursor: cursor.nullable() };
const coverage = { scanned: z.int().nonnegative(), partial: z.boolean(), reasons: z.array(z.string()) };
const address = z.strictObject({ name: z.string().nullable(), address: z.string() });
const addresses = z.array(address);
const roles = ["inbox", "drafts", "sent", "trash", "junk", "archive"] as const;
const count = z.int().nonnegative().nullable();
const common = {
  ...message, folder_id: folder, internal_date: z.iso.datetime(),
  read: z.boolean(), flagged: z.boolean(), subject: z.string(),
};
const summaries = z.array(z.strictObject({
  ...common, sender: address.nullable(), clipped: z.boolean(),
  has_attachment: z.boolean().nullable(), snippet: z.string().optional(),
}));
const term = z.string().regex(/^[^\p{Cc}\p{Cs}]*$/u).trim().min(1)
  .refine(value => Array.from(value).length <= LIMITS.searchTermChars).optional();
const date = z.iso.date().refine(value => !value.startsWith("0000-"));

export const readTools: ToolDefinition[] = [
  defineTool({
    name: "account_status", title: "Check mail access",
    description: "Check IMAP access, verified folders and available operations. Optional SMTP authentication requires owner opt-in and sends no mail.",
    annotations: TOOL_ANNOTATIONS.account_status,
    inputSchema: z.strictObject({ check_smtp: z.boolean().default(false) }),
    outputSchema: z.strictObject({
      account_masked: z.string(), imap: z.literal("authenticated"),
      roles: z.strictObject({
        inbox: folder.optional(), drafts: folder.optional(), sent: folder.optional(),
        trash: folder.optional(), junk: folder.optional(), archive: folder.optional(),
      }),
      smtp: z.enum(["disabled", "not_checked", "authenticated"]),
      allow_send: z.boolean(), form_available: z.boolean(), send_ready: z.boolean(),
      can_move: z.boolean(), can_save_draft: z.boolean(), can_update_draft: z.boolean(),
    }),
    async handler({ check_smtp }, ctx) {
      const status = await ctx.store.status(options(ctx));
      const enabled = ctx.config.allowSend;
      if (enabled && check_smtp) await ctx.submitter.probe(options(ctx));
      const authenticated = enabled && ctx.submitter.authenticated;
      const form = ctx.approval.available;
      const ledger = (status.can_update_draft || authenticated) && await ctx.ledger.available().catch(() => false);
      return {
        ...status, can_update_draft: status.can_update_draft && ledger,
        smtp: !enabled ? "disabled" as const : authenticated ? "authenticated" as const : "not_checked" as const,
        allow_send: enabled, form_available: form,
        send_ready: authenticated && form && ledger && !!status.roles.drafts && !!status.roles.sent &&
          senderAllowed(ctx.config),
      };
    },
  }),
  defineTool({
    name: "list_folders", title: "List mail folders",
    description: "List exact folder paths and IDs with verified roles and optional counts. Repeat the same options with next_cursor.",
    annotations: TOOL_ANNOTATIONS.list_folders,
    inputSchema: z.strictObject({ ...page, include_counts: z.boolean().default(false) }),
    outputSchema: z.strictObject({
      ...next, items: z.array(z.strictObject({
        folder_id: folder, path: z.string(), delimiter: z.string().nullable(), role: z.enum(roles).nullable(),
        selectable: z.boolean(), total: count, unread: count,
      })),
    }),
    handler: (input, ctx) => ctx.store.listFolders(input, options(ctx)),
  }),
  defineTool({
    name: "search_messages", title: "Search mail",
    description: "Match all filters in one folder, newest UID first. Dates use inclusive since and exclusive before, defaulting to the last 30 calendar days. Continue even an empty page when next_cursor is present. Use snippet_chars 0 to skip bodies.",
    annotations: TOOL_ANNOTATIONS.search_messages,
    inputSchema: z.strictObject({
      ...page, ...brief, folder: z.union([folder, z.literal("inbox")]).default("inbox"),
      from: term, to: term, subject: term, body: term,
      since: date.optional(), before: date.optional(),
      unseen: z.boolean().optional(), flagged: z.boolean().optional(), has_attachment: z.boolean().optional(),
    }).refine(({ since, before }) => !since || !before || since < before),
    outputSchema: z.strictObject({
      ...next, ...coverage, items: summaries, folder_id: folder,
      since: date.nullable(), before: date.nullable(), high_water_uid: z.string().regex(/^\d+$/),
    }),
    handler: (input, ctx) => ctx.store.searchMessages(input, options(ctx)),
  }),
  defineTool({
    name: "get_message", title: "Read a message",
    description: "Read headers and one page of untrusted message text without marking it read. Repeat the same ID and max_chars with body_cursor.",
    annotations: TOOL_ANNOTATIONS.get_message,
    inputSchema: z.strictObject({
      ...message, max_chars: z.int().min(1).max(LIMITS.readMaxChars).default(LIMITS.readDefaultChars),
      body_cursor: cursor.optional(),
    }),
    outputSchema: z.strictObject({
      ...common, from: addresses, reply_to: addresses, to: addresses, cc: addresses,
      internet_message_id: z.string().nullable(), headers_incomplete: z.boolean(),
      body: z.strictObject({
        text: z.string(), source: z.enum(["plain", "html", "none"]), offset_chars: z.int().nonnegative(),
        truncated: z.boolean(), next_body_cursor: cursor.nullable(),
      }),
    }),
    handler: (input, ctx) => ctx.store.getMessage(input, options(ctx)),
  }),
  defineTool({
    name: "get_thread", title: "Read a conversation",
    description: "Infer a conversation from message references in the anchor folder and optionally Sent. Returns oldest first with coverage gaps.",
    annotations: TOOL_ANNOTATIONS.get_thread,
    inputSchema: z.strictObject({ ...message, ...page, ...brief, include_sent: z.boolean().default(true) }),
    outputSchema: z.strictObject({
      ...next, ...coverage, items: summaries, anchor_message_id: message.message_id, folders: z.array(folder),
      method: z.literal("references"), window_per_folder: z.int().positive(),
    }),
    handler: (input, ctx) => ctx.store.getThread(input, options(ctx)),
  }),
  defineTool({
    name: "list_attachments", title: "List attachments",
    description: "List attachment metadata in MIME order. Part IDs expire after ten minutes. No file content is returned.",
    annotations: TOOL_ANNOTATIONS.list_attachments,
    inputSchema: z.strictObject({ ...message, ...page, include_inline: z.boolean().default(false) }),
    outputSchema: z.strictObject({
      ...next, items: z.array(z.strictObject({
        ...part, filename: z.string().nullable(), content_type: z.string(), size_bytes: count,
        inline: z.boolean(), metadata_incomplete: z.boolean(),
      })),
    }),
    handler: (input, ctx) => ctx.store.listAttachments(input, options(ctx)),
  }),
  defineTool({
    name: "download_attachment", title: "Read one attachment chunk",
    description: "Expose one selected chunk to chat as base64. Decode each chunk separately, then concatenate bytes. The final chunk includes the whole file SHA-256. Maximum file size is 1 MiB.",
    annotations: TOOL_ANNOTATIONS.download_attachment,
    inputSchema: z.strictObject({
      ...message, ...part, max_bytes: z.int().min(1).max(LIMITS.chunkMaxBytes).default(LIMITS.chunkDefaultBytes),
      cursor: cursor.optional(),
    }),
    outputSchema: z.strictObject({
      ...message, ...part, ...next, data_base64: z.string(), offset_bytes: z.int().nonnegative(),
      length_bytes: z.int().min(0).max(LIMITS.chunkMaxBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }),
    handler: (input, ctx) => ctx.store.downloadAttachment(input, options(ctx)),
  }),
];
