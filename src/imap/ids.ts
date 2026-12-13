import { sha256 } from "../mail/content.js";
import { LIMITS, TIMEOUTS } from "../config.js";
import type { DraftRef } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import {
  decodeMessageId, encodeMessageId, mintHandle,
  type AttachmentId, type Cursor, type DraftId, type FolderId, type MessageId, type StableMessageId,
} from "../types.js";

export function fitsResult(data: unknown) {
  return Buffer.byteLength(JSON.stringify({ ok: true, data })) <= LIMITS.resultBytes;
}

// A cursor has a fixed on-wire size. Reserve it before admitting the next record.
export const cursorSpace = "c_" + "0".repeat(32);
export function fitsPage(items: readonly unknown[], item: unknown, fields: object = {}) {
  if (fitsResult({ ...fields, items: [...items, item], next_cursor: cursorSpace })) return true;
  if (!items.length) throw new IcloudMailError("LIMIT_EXCEEDED");
  return false;
}

type PartHandle = { message: MessageId; section: string; fingerprint: string; expires: number };
type Continuation = { binding: string; state: unknown; expires: number };

export function validUid(uid: number) {
  return Number.isInteger(uid) && uid >= 1 && uid <= 0xffff_ffff;
}

// One table per store. The account is immutable for the life of the session.
// Stable IDs never leave the adapter/ledger boundary.
export class Handles {
  private folders = new Map<string, FolderId>();
  private messages = new Map<MessageId, StableMessageId>();
  private byTuple = new Map<StableMessageId, MessageId>();
  private drafts = new Map<DraftId, DraftRef>();
  private draftByTuple = new Map<StableMessageId, DraftRef>();
  private parts = new Map<AttachmentId, PartHandle>();
  private cursors = new Map<Cursor, Continuation>();
  private generations = new Map<string, { validity: string; selection?: object; epoch: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  folder(path: string) {
    const id = this.folders.get(path) ?? mintHandle("folder");
    this.folders.set(path, id);
    return id;
  }

  observe(path: string, validity: string, selection?: object) {
    const prior = this.generations.get(path);
    if (prior && prior.validity === validity && prior.selection === selection) return prior.epoch;
    if (prior) {
      for (const [id, stable] of this.messages) {
        if (decodeMessageId(stable).folder === path) this.invalidate(id);
      }
    }
    const epoch = (prior?.epoch ?? 0) + 1;
    this.generations.set(path, { validity, selection, epoch });
    return epoch;
  }

  message(path: string, validity: string, uid: number) {
    if (!validUid(uid)) throw new IcloudMailError("STALE_ID");
    const stable = encodeMessageId({ folder: path, uidvalidity: validity, uid: String(uid) });
    const id = this.byTuple.get(stable) ?? mintHandle("message");
    this.messages.set(id, stable);
    this.byTuple.set(stable, id);
    return id;
  }

  stable(id: MessageId) {
    const stable = this.messages.get(id);
    if (!stable) throw new IcloudMailError("STALE_ID");
    return stable;
  }

  identity(id: MessageId) {
    return decodeMessageId(this.stable(id));
  }

  invalidate(id: MessageId) {
    const stable = this.messages.get(id);
    if (!stable) return;
    this.messages.delete(id);
    this.byTuple.delete(stable);
    this.draftByTuple.delete(stable);
    // Retain only the offline draft lookup so a previously recorded receipt
    // can still be returned. No live operation accepts an invalidated ref.
    for (const [key, part] of this.parts) if (part.message === id) this.parts.delete(key);
  }

  draft(id: MessageId): DraftRef {
    const stable_id = this.stable(id);
    let ref = this.draftByTuple.get(stable_id);
    if (!ref) {
      ref = Object.freeze({ stable_id, draft_id: mintHandle("draft"), untracked_revision: mintHandle("revision") });
      this.drafts.set(ref.draft_id, ref);
      this.draftByTuple.set(stable_id, ref);
    }
    return ref;
  }

  resolveDraft(id: DraftId) {
    const ref = this.drafts.get(id);
    if (!ref) throw new IcloudMailError("STALE_ID");
    return ref;
  }

  liveMessage(ref: DraftRef) {
    const id = this.byTuple.get(ref.stable_id);
    if (!id || this.draftByTuple.get(ref.stable_id) !== ref) throw new IcloudMailError("STALE_ID");
    return id;
  }

  part(message: MessageId, section: string, fingerprint: string) {
    const now = this.now();
    for (const [id, part] of this.parts) {
      if (part.expires <= now) this.parts.delete(id);
      else if (part.message === message && part.section === section && part.fingerprint === fingerprint) return id;
    }
    const id = mintHandle("attachment");
    this.parts.set(id, { message, section, fingerprint, expires: now + TIMEOUTS.attachmentMs });
    return id;
  }

  resolvePart(message: MessageId, id: AttachmentId) {
    const part = this.parts.get(id);
    if (!part || part.message !== message || part.expires <= this.now()) throw new IcloudMailError("STALE_ID");
    this.stable(message);
    return part;
  }

  // The binding includes a unique operation tag and its normalized arguments.
  // State is always created here, never deserialized from a caller's cursor.
  continuation<T>(binding: readonly unknown[]) {
    const key = sha256(JSON.stringify(binding));
    return {
      save: (state: T, expiry = Infinity) => {
        const now = this.now();
        for (const [id, entry] of this.cursors) if (entry.expires <= now) this.cursors.delete(id);
        const cursor = mintHandle("cursor");
        this.cursors.set(cursor, { binding: key, state, expires: Math.min(expiry, now + TIMEOUTS.cursorMs) });
        return cursor;
      },
      load: (cursor: Cursor) => {
        const entry = this.cursors.get(cursor);
        if (!entry || entry.binding !== key || entry.expires <= this.now()) throw new IcloudMailError("INVALID_CURSOR");
        return entry.state as T;
      },
    };
  }

  clear() {
    this.messages.clear();
    this.byTuple.clear();
    this.draftByTuple.clear();
    this.drafts.clear();
    this.generations.clear();
    this.parts.clear();
    this.folders.clear();
    this.cursors.clear();
  }
}
