import { TIMEOUTS } from "../config.js";
import type {
  Acceptance, DraftContent, FrozenMessage, SentContent, SmtpOutcome, SubmissionClaim,
  ToolContext, TrackedRevision, VerifiedDraft,
} from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import type { DraftKey, SendInput, SendPreview, SendReceipt, SendReview, SentCopy } from "../types.js";
import { approve, card, options } from "../approval.js";
import { buildMime } from "./compose.js";
import { sha256 } from "../mail/content.js";
import { checkSend, envelopeHash } from "./policy.js";
import { recordOutcome } from "./ledger.js";
import { checkPreview, consume, remember, type Snapshot } from "./previews.js";
import { liveDraft, tracked } from "./service.js";

function envelope(c: DraftContent) {
  return { from: c.from, to: [...c.to, ...c.cc, ...c.bcc] };
}

function draftIdentity({ message, flags }: VerifiedDraft): string {
  return JSON.stringify([message.folder_id, message.message_id, flags]);
}

function sendCard(snapshot: Snapshot) {
  return card("approve_send", "Send this email now? Submission cannot be undone.", "Approve sending this email", {
    account: snapshot.review.from, expires_at: new Date(snapshot.expires).toISOString(),
    draft_id: snapshot.draft_id, revision: snapshot.revision, ...snapshot.review,
  });
}

async function preview(ctx: ToolContext, key: DraftKey, current: TrackedRevision): Promise<SendPreview> {
  const live = await liveDraft(ctx, key, current);
  const c = live.content;
  checkSend(c, ctx.config);
  const frozen: FrozenMessage = { wire: await buildMime(c, false), envelope: envelope(c) };
  const review: SendReview = {
    from: c.from, to: [...c.to], cc: [...c.cc], bcc: [...c.bcc], subject: c.subject,
    body: c.body, in_reply_to: c.in_reply_to,
    attachments: c.attachments.map(f => ({
      filename: f.filename, content_type: f.content_type, size_bytes: f.size_bytes,
      origin: { message_id: f.origin.message_id, attachment_id: f.origin.attachment_id }, sha256: f.sha256,
    })),
    partial_acceptance_possible: true,
    warnings: ["SMTP may accept only some recipients. A copy of this draft will remain in Drafts."],
  };
  options(ctx);
  const snapshot: Snapshot = {
    ...key, generation: Symbol(), frozen, review, store: ctx.store, account: ctx.config.requireAccount().accountId,
    identity: draftIdentity(live), expires: ctx.now() + TIMEOUTS.previewMs,
    intent: {
      ...current, envelope_sha256: envelopeHash(frozen.envelope), wire_sha256: sha256(frozen.wire),
      recipient_count: frozen.envelope.to.length,
    },
  };
  sendCard(snapshot); // Refuse a review that cannot fit before issuing a token.
  return {
    ...key, state: "awaiting_confirmation", sent: false, preview: structuredClone(review),
    expires_at: new Date(snapshot.expires).toISOString(), confirmation_token: remember(ctx, snapshot),
  };
}

async function revalidate(ctx: ToolContext, snapshot: Snapshot, deadline: number): Promise<DraftContent> {
  checkPreview(ctx, snapshot, deadline);
  const live = await liveDraft(ctx, snapshot, snapshot.intent, deadline).catch(error => {
    if (error instanceof IcloudMailError && ["DRAFT_NOT_FOUND", "MIME_UNSUPPORTED"].includes(error.code)) {
      throw new IcloudMailError("DRAFT_CHANGED");
    }
    throw error;
  });
  checkPreview(ctx, snapshot, deadline);
  if (draftIdentity(live) !== snapshot.identity || envelopeHash(envelope(live.content)) !== snapshot.intent.envelope_sha256) {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
  checkSend(live.content, ctx.config);
  return live.content;
}

function receipt(
  key: DraftKey, id: string, outcome: Acceptance, already: boolean,
  sent_copy: SentCopy, warnings: string[], rejected?: string[],
): SendReceipt {
  if (outcome.state === "partial") warnings.push("Only some recipients were accepted. Do not resubmit this draft.");
  if (sent_copy !== "verified") warnings.push("The Sent copy could not be verified. Do not resend.");
  return {
    ...key, state: outcome.state === "partial" ? "smtp_partial" : "smtp_accepted",
    smtp_accepted: true, internet_message_id: id, accepted_at: outcome.accepted_at,
    accepted_count: outcome.accepted_count, rejected_count: outcome.rejected_count,
    already_accepted: already, sent_copy, draft_retained: true, warnings,
    ...(rejected?.length ? { rejected_recipients: rejected } : {}),
  };
}

async function fileSent(
  ctx: ToolContext, claim: SubmissionClaim, outcome: Acceptance, expected: SentContent, mime: Buffer,
): Promise<SentCopy> {
  const deadline = Math.min(ctx.deadlineMs ?? Infinity, ctx.now() + TIMEOUTS.sentFilingMs);
  let status: SentCopy;
  let filing = false;
  try {
    status = await ctx.store.findSent(expected, options(ctx, deadline));
    if (status === "missing" && outcome.state === "accepted") {
      options(ctx, deadline);
      if (await ctx.ledger.claimFiling(claim)) {
        filing = true;
        status = await ctx.store.appendSent({ expected, mime }, options(ctx, deadline));
      } else {
        status = "unverified";
      }
    }
  } catch (error) {
    if (filing && error instanceof IcloudMailError && error.effect === "none" && error.code === "QUOTA_EXCEEDED") {
      status = "missing";
    } else {
      status = "unverified";
    }
  }
  await ctx.ledger.recordSentCopy(claim, status).catch(() => undefined);
  return status;
}

async function submit(
  ctx: ToolContext, key: DraftKey, snapshot: Snapshot, content: DraftContent, deadline: number,
): Promise<SendReceipt> {
  checkPreview(ctx, snapshot, deadline);
  const claim = await ctx.ledger.reserveSubmission(snapshot.intent, ctx.now());
  let outcome: SmtpOutcome;
  try {
    checkPreview(ctx, snapshot, deadline);
    outcome = await ctx.submitter.submit(claim, snapshot.frozen, options(ctx));
  } catch (error) {
    // Only the adapter's explicit pre-effect failures are proof of non-execution.
    const definite = error instanceof IcloudMailError && error.effect === "none";
    await recordOutcome(ctx.ledger, claim, { state: definite ? "rejected" : "uncertain" });
    if (definite) throw error;
    throw new IcloudMailError("SEND_UNCERTAIN", { internet_message_id: claim.internet_message_id });
  }
  const committed = await recordOutcome(ctx.ledger, claim, outcome);
  if (outcome.state === "uncertain") {
    throw new IcloudMailError("SEND_UNCERTAIN", { internet_message_id: claim.internet_message_id });
  }
  if (!("accepted_count" in outcome)) throw new IcloudMailError("SEND_REJECTED");
  const warnings: string[] = [];
  let sent_copy: SentCopy = "unverified";
  if (!committed) {
    warnings.push("SMTP accepted mail but the receipt could not be saved. Inspect Mail manually. Do not resend.");
  } else {
    // From this point even cancellation or a broken ledger cannot turn an
    // observed positive DATA reply into a send failure.
    sent_copy = await fileSent(ctx, claim, outcome, { ...content, bcc: [] }, snapshot.frozen.wire)
      .catch(() => "unverified" as const);
  }
  return receipt(key, claim.internet_message_id, outcome, false, sent_copy, warnings, outcome.rejected_recipients);
}

export async function send(input: SendInput, ctx: ToolContext): Promise<SendPreview | SendReceipt> {
  if (ctx.config.allowSend !== true) throw new IcloudMailError("SEND_DISABLED");
  ctx.config.requireAccount();
  const key = { draft_id: input.draft_id, revision: input.revision };
  const ref = ctx.store.resolveDraft(key.draft_id);
  const entry = await ctx.ledger.lookup(ref.stable_id);
  if (entry?.receipt && entry.revision === key.revision && entry.internet_message_id) {
    return receipt(key, entry.internet_message_id, entry.receipt, true, entry.receipt.sent_copy, []);
  }

  const snapshot = input.action === "confirm" ? consume(ctx, key, input.confirmation_token) : undefined;
  const current = tracked(key, ref, entry);
  if (!ctx.approval.available) throw new IcloudMailError("CONFIRMATION_REQUIRED");
  if (!ctx.submitter.authenticated || !await ctx.ledger.available()) throw new IcloudMailError("SEND_BLOCKED");
  if (snapshot) {
    if (input.confirm_subject !== snapshot.review.subject) throw new IcloudMailError("CONFIRM_SUBJECT_MISMATCH");
    if (snapshot.intent.stable_id !== current.stable_id ||
        snapshot.intent.semantic_sha256 !== current.semantic_sha256 ||
        snapshot.intent.internet_message_id !== current.internet_message_id) {
      throw new IcloudMailError("DRAFT_CHANGED");
    }
  }
  const drafts = await ctx.store.resolveFolder("drafts", options(ctx));
  const sent = await ctx.store.resolveFolder("sent", options(ctx));
  if (drafts.role !== "drafts" || sent.role !== "sent" || !drafts.selectable || !sent.selectable ||
      drafts.folder_id === sent.folder_id || drafts.path === sent.path) {
    throw new IcloudMailError("FOLDER_NOT_FOUND");
  }
  if (!snapshot) return preview(ctx, key, current);
  await revalidate(ctx, snapshot, Math.min(snapshot.expires, ctx.deadlineMs ?? Infinity));
  const deadline = await approve(ctx, sendCard(snapshot), snapshot.expires);
  // The folder directory and SMTP status can change while the form is open.
  // liveDraft below independently rechecks the Drafts role and UID tuple.
  const filing = await ctx.store.resolveFolder("sent", options(ctx, deadline));
  if (!filing.selectable || filing.role !== "sent" || filing.folder_id !== sent.folder_id || filing.path !== sent.path) {
    throw new IcloudMailError("FOLDER_NOT_FOUND");
  }
  if (!ctx.submitter.authenticated) throw new IcloudMailError("SEND_BLOCKED");
  const content = await revalidate(ctx, snapshot, deadline);
  return submit(ctx, key, snapshot, content, deadline);
}
