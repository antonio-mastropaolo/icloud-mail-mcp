import type {
  DraftContent, DraftRef, LedgerEntry, ToolContext, TrackedRevision, VerifiedDraft,
} from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import {
  mintHandle, type DeletedDraft, type DraftFields, type DraftKey, type DraftStatus, type GetDraftInput,
  type SavedDraft, type UpdatedDraft, type UpdateDraftInput,
} from "../types.js";
import { approve, card, checkExpiry, options } from "../approval.js";
import { buildMime, compose } from "./compose.js";
import { attachmentFields, semanticHash } from "../mail/content.js";
import { checkContent } from "./policy.js";
import { eligibleRevision } from "./ledger.js";
import { clearPreview } from "./previews.js";

function status(ref: DraftRef, entry?: LedgerEntry | null): DraftStatus {
  return {
    draft_id: ref.draft_id, revision: entry?.revision ?? ref.untracked_revision,
    revision_state: entry?.revision_state ?? (entry === null ? "untracked" : "blocked"),
    submission: entry?.submission ?? "unknown",
  };
}

export async function readStatus(ref: DraftRef, ctx: ToolContext): Promise<DraftStatus> {
  return status(ref, await ctx.ledger.lookup(ref.stable_id).catch(() => undefined));
}

export async function get(input: GetDraftInput, ctx: ToolContext) {
  const ref = ctx.store.resolveDraft(input.draft_id);
  const current = await readStatus(ref, ctx);
  const saved = await ctx.store.getDraft({ ...input, revision: current.revision }, options(ctx));
  if (saved.ref.stable_id !== ref.stable_id || saved.ref.draft_id !== input.draft_id) {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
  return { ...saved.message, ...current };
}

export function tracked(key: DraftKey, ref: DraftRef, entry: LedgerEntry | null): TrackedRevision {
  if (ref.draft_id !== key.draft_id) throw new IcloudMailError("DRAFT_CHANGED");
  return eligibleRevision(entry, { stable_id: ref.stable_id, revision: key.revision });
}

export async function liveDraft(
  ctx: ToolContext, key: DraftKey, expected: TrackedRevision, deadline?: number,
): Promise<VerifiedDraft> {
  const live = await ctx.store.findDraft({ draft_id: key.draft_id, revision: key.revision }, options(ctx, deadline));
  const { content, ref, message } = live;
  if (ref.stable_id !== expected.stable_id || ref.draft_id !== key.draft_id || message.headers_incomplete ||
      expected.revision !== key.revision || semanticHash(content) !== expected.semantic_sha256 ||
      content.internet_message_id !== expected.internet_message_id || content.from !== ctx.config.requireAccount().email) {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
  checkContent(content);
  return live;
}

async function append(content: DraftContent, ctx: ToolContext) {
  const revision = mintHandle("revision");
  const semantic_sha256 = semanticHash(content);
  const mime = await buildMime(content, true);
  const call = options(ctx);
  let saved: VerifiedDraft;
  try {
    saved = await ctx.store.appendDraft({ mime, expected: content, revision }, call);
  } catch (error) {
    if (error instanceof IcloudMailError) throw error;
    throw new IcloudMailError("DRAFT_SAVE_UNCERTAIN", { internet_message_id: content.internet_message_id });
  }
  if (semanticHash(saved.content) !== semantic_sha256 || saved.message.headers_incomplete) {
    throw new IcloudMailError("DRAFT_SAVE_UNCERTAIN", { known_ids: [saved.ref.draft_id] });
  }
  const record: TrackedRevision = {
    stable_id: saved.ref.stable_id, revision, semantic_sha256, internet_message_id: content.internet_message_id,
  };
  return { saved, record };
}

function result(saved: VerifiedDraft, record: TrackedRevision, warnings: string[]): SavedDraft {
  return {
    draft: {
      ...saved.message, draft_id: saved.ref.draft_id, revision: record.revision,
      revision_state: "current", submission: "unattempted",
    },
    verified: true, sent: false, warnings,
  };
}

export async function save(ctx: ToolContext, content: DraftContent, warnings: string[] = []): Promise<SavedDraft> {
  const { saved, record } = await append(content, ctx);
  const response = result(saved, record, warnings);
  try {
    await ctx.ledger.track(record);
  } catch {
    Object.assign(response.draft, status(saved.ref));
    warnings.push("Tracking failed. Inspect this saved copy and send manually in Mail.");
  }
  return response;
}

function changedFields(before: DraftContent, after: DraftContent): (keyof DraftFields)[] {
  const fields = ["to", "cc", "bcc", "subject", "body", "attachments"] as const;
  return fields.filter(field => field === "attachments"
    ? JSON.stringify(attachmentFields(before.attachments)) !== JSON.stringify(attachmentFields(after.attachments))
    : JSON.stringify(before[field]) !== JSON.stringify(after[field]));
}

export async function update(input: UpdateDraftInput, ctx: ToolContext): Promise<UpdatedDraft> {
  const ref = ctx.store.resolveDraft(input.draft_id);
  const current = tracked(input, ref, await ctx.ledger.lookup(ref.stable_id));
  options(ctx);
  const claim = await ctx.ledger.claimEdit(current);
  clearPreview(ctx.ledger);
  let replacement: Awaited<ReturnType<typeof append>> | undefined;
  try {
    const { content } = await liveDraft(ctx, input, current);
    const edited = await compose(input.patch, ctx, content, content);
    const changed_fields = changedFields(content, edited);
    if (!changed_fields.length) throw new IcloudMailError("INVALID_ARGUMENT");
    replacement = await append(edited, ctx);
    await liveDraft(ctx, input, current);
    await ctx.ledger.completeEdit(claim, replacement.record);
    return {
      ...result(replacement.saved, replacement.record, ["Previous revision retained in Drafts."]),
      previous_draft_id: ref.draft_id, changed_fields,
    };
  } catch (error) {
    if (replacement) {
      await ctx.ledger.blockEdit(claim, replacement.record).catch(() => undefined);
      throw new IcloudMailError("DRAFT_UPDATE_PARTIAL", {
        known_ids: [ref.draft_id, replacement.saved.ref.draft_id],
        internet_message_id: replacement.record.internet_message_id,
      });
    }
    const uncertain = error instanceof IcloudMailError && error.effect !== "none";
    await ctx.ledger.abortChange(claim, uncertain ? "uncertain" : "no_effect").catch(() => undefined);
    throw error;
  }
}

export async function dispose(key: DraftKey, ctx: ToolContext): Promise<DeletedDraft> {
  const ref = ctx.store.resolveDraft(key.draft_id);
  const current = status(ref, await ctx.ledger.lookup(ref.stable_id));
  if (current.revision !== key.revision || current.revision_state === "blocked" ||
      current.submission === "in_progress" || current.submission === "uncertain") {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
  const plan = await ctx.store.prepareDraftTrash(key, options(ctx));
  if (plan.kind !== "draft" || plan.stable_id !== ref.stable_id || plan.draft_id !== key.draft_id ||
      plan.revision !== key.revision || plan.source.role !== "drafts" || plan.destination.role !== "trash" ||
      plan.source.folder_id === plan.destination.folder_id || plan.source.path === plan.destination.path) {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
  const request = card("approve_move", "Move this draft to Trash?", "Move this draft to Trash", {
    account: ctx.config.requireAccount().email, source: plan.source.path, destination: plan.destination.path,
    subject: plan.subject, recipients: plan.recipients, date: plan.internal_date,
    draft_id: key.draft_id, revision: key.revision, warning: "Mail may permanently remove items from Trash.",
  });
  const deadline = await approve(ctx, request);
  const claim = await ctx.ledger.claimTrash({ stable_id: ref.stable_id, revision: key.revision }, current.revision_state);
  clearPreview(ctx.ledger);
  let moved = false;
  try {
    checkExpiry(ctx, deadline);
    const result = await ctx.store.deleteDraftToTrash(plan, options(ctx, deadline));
    moved = true;
    await ctx.ledger.completeTrash(claim);
    return { draft_id: key.draft_id, revision: key.revision, ...result };
  } catch (error) {
    const uncertain = moved || !(error instanceof IcloudMailError) || error.effect !== "none";
    await ctx.ledger.abortChange(claim, uncertain ? "uncertain" : "no_effect").catch(() => undefined);
    if (uncertain) throw new IcloudMailError("MOVE_UNCERTAIN", { known_ids: [key.draft_id] });
    throw error;
  }
}
