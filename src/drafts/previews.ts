import { TIMEOUTS } from "../config.js";
import type { FrozenMessage, Ledger, MailStore, SubmissionIntent, ToolContext } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import { mintHandle, type ConfirmationToken, type DraftKey, type SendReview } from "../types.js";
import { checkExpiry } from "../approval.js";
import { sha256 } from "../mail/content.js";

export type Snapshot = DraftKey & {
  generation: symbol;
  account: string;
  store: MailStore;
  expires: number;
  intent: SubmissionIntent;
  frozen: FrozenMessage;
  review: SendReview;
  identity: string;
};

type Slot = { generation: symbol; hash: string; snapshot?: Snapshot; timer: NodeJS.Timeout };
// The ledger and store are per session. Request contexts and their gateways
// are short-lived, so never use those as the session identifier.
const slots = new WeakMap<Ledger, Slot>();

export function clearPreview(ledger: Ledger): void {
  const slot = slots.get(ledger);
  if (slot) clearTimeout(slot.timer);
  slots.delete(ledger);
}

export function remember(ctx: ToolContext, snapshot: Snapshot): ConfirmationToken {
  clearPreview(ctx.ledger);
  const token = mintHandle("confirmation");
  const slot: Slot = {
    generation: snapshot.generation, hash: sha256(token), snapshot,
    // Retain only the digest tombstone for an explicit expiration error.
    timer: setTimeout(() => { delete slot.snapshot; }, TIMEOUTS.previewMs).unref(),
  };
  slots.set(ctx.ledger, slot);
  return token;
}

export function consume(ctx: ToolContext, key: DraftKey, token: ConfirmationToken): Snapshot {
  const slot = slots.get(ctx.ledger);
  if (!slot || slot.hash !== sha256(token)) throw new IcloudMailError("CONFIRMATION_INVALID");
  // Keep the generation while approval is outstanding. A replacement preview
  // or an edit invalidates even a form that is already on screen.
  clearTimeout(slot.timer);
  slot.hash = "";
  const snapshot = slot.snapshot;
  delete slot.snapshot;
  if (!snapshot) throw new IcloudMailError("CONFIRMATION_EXPIRED");
  checkExpiry(ctx, snapshot.expires);
  if (snapshot.store !== ctx.store || snapshot.account !== ctx.config.requireAccount().accountId ||
      snapshot.draft_id !== key.draft_id || snapshot.revision !== key.revision) {
    throw new IcloudMailError("CONFIRMATION_INVALID");
  }
  return snapshot;
}

export function checkPreview(ctx: ToolContext, snapshot: Snapshot, deadline: number): void {
  checkExpiry(ctx, deadline);
  if (slots.get(ctx.ledger)?.generation !== snapshot.generation) {
    throw new IcloudMailError("CONFIRMATION_INVALID");
  }
}
