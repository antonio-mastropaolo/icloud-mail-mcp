import { z } from "zod";
import { defineTool, TOOL_ANNOTATIONS, type MovePlan, type ToolContext, type ToolDefinition } from "../contracts.js";
import { approve, card, options } from "../approval.js";
import { IcloudMailError } from "../errors.js";
import { handleSchema } from "../types.js";

const message = { message_id: handleSchema("message") };
const folder = handleSchema("folder");
const flagResult = z.strictObject({ ...message, read: z.boolean(), flagged: z.boolean(), changed: z.boolean() });
const moveResult = z.strictObject({
  old_message_id: message.message_id, old_folder_id: folder, new_message_id: message.message_id, new_folder_id: folder,
});

async function approveTrash(plan: MovePlan, ctx: ToolContext) {
  const request = card("approve_move", "Move this message to Trash?", "Move this message to Trash", {
    account: ctx.config.requireAccount().email, source: plan.source.path, destination: plan.destination.path,
    subject: plan.subject, sender: plan.sender, date: plan.internal_date,
    warning: "Mail may permanently remove this message from Trash.",
  });
  return approve(ctx, request);
}

export const organizeTools: ToolDefinition[] = [
  defineTool({
    name: "mark", title: "Mark read or unread",
    description: "Set one message's read state and verify its flags.",
    annotations: TOOL_ANNOTATIONS.mark, inputSchema: z.strictObject({ ...message, read: z.boolean() }),
    outputSchema: flagResult,
    handler: ({ message_id, read }, ctx) => ctx.store.setFlags(message_id, { read }, options(ctx)),
  }),
  ...(["flag", "unflag"] as const).map(name => defineTool({
    name, title: name === "flag" ? "Flag a message" : "Unflag a message",
    description: name === "flag" ? "Star one message and verify its flags." : "Remove the star from one message and verify its flags.",
    annotations: TOOL_ANNOTATIONS[name], inputSchema: z.strictObject(message), outputSchema: flagResult,
    handler: ({ message_id }, ctx) => ctx.store.setFlags(message_id, { flagged: name === "flag" }, options(ctx)),
  })),
  defineTool({
    name: "move_message", title: "Move a message",
    description: "Move one non-draft to an existing folder. Moving to Trash requires human approval. Use the new message ID after the move.",
    annotations: TOOL_ANNOTATIONS.move_message,
    inputSchema: z.strictObject({ ...message, destination_folder: folder }), outputSchema: moveResult,
    async handler(input, ctx) {
      const plan = await ctx.store.prepareMove(input, options(ctx));
      const deadline = plan.destination.role === "trash" ? await approveTrash(plan, ctx) : ctx.deadlineMs;
      return ctx.store.moveMessage(plan, options(ctx, deadline));
    },
  }),
  defineTool({
    name: "archive", title: "Archive a message",
    description: "Move one non-draft to the verified Archive folder and return its new ID.",
    annotations: TOOL_ANNOTATIONS.archive, inputSchema: z.strictObject(message), outputSchema: moveResult,
    async handler(input, ctx) {
      const archive = await ctx.store.resolveFolder("archive", options(ctx));
      const plan = await ctx.store.prepareMove({ ...input, destination_folder: archive.folder_id }, options(ctx));
      if (plan.destination.role !== "archive") throw new IcloudMailError("FOLDER_NOT_FOUND");
      return ctx.store.moveMessage(plan, options(ctx));
    },
  }),
];
