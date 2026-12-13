import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Config } from "../config.js";
import type {
  ChangeClaim, Ledger, LedgerEntry, Logger, RevisionKey, SmtpOutcome, SubmissionClaim, TrackedRevision,
} from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import { handleSchema, type StableMessageId } from "../types.js";
import { Storage } from "./storage.js";
import { clearPreview } from "./previews.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const generatedId = z.string().max(256).regex(/^<[a-zA-Z0-9._-]{16,}@[a-zA-Z0-9.-]+>$/);
const sentCopy = z.enum(["verified", "missing", "unverified"]);
const rowSchema = z.object({
  revision: handleSchema("revision"),
  status: z.enum(["current", "superseded", "untracked", "blocked"]),
  semantic: digest.nullable(),
  message_id: generatedId.nullable(),
  change_kind: z.enum(["edit", "trash"]).nullable(),
  change_id: z.string().nullable(),
  attempt: z.string().nullable(),
  state: z.enum(["accepted", "partial", "in_progress", "rejected", "uncertain"]).nullable(),
  accepted_at: z.iso.datetime().nullable(),
  accepted: z.int().positive().nullable(),
  rejected: z.int().nonnegative().nullable(),
  sent_copy: sentCopy.nullable(),
});

function requireOne(result: { changes: number | bigint }): void {
  if (result.changes !== 1) throw new IcloudMailError("DRAFT_CHANGED");
}

// At most one attempt is active per account. If recording its outcome fails,
// the worker has stopped but its PID can remain live for the entire session.
// Remember which claim needs conservative recovery without retrying the write.
const interrupted = new WeakMap<Ledger, string>();

export async function recordOutcome(ledger: Ledger, claim: SubmissionClaim, result: SmtpOutcome): Promise<boolean> {
  try {
    if ("accepted_count" in result) {
      const { accepted_at, accepted_count, rejected_count } = result;
      await ledger.recordSubmission(claim, { state: result.state, accepted_at, accepted_count, rejected_count });
    } else {
      await ledger.recordSubmission(claim, { state: result.state });
    }
    return true;
  } catch {
    interrupted.set(ledger, claim.attempt_id);
    return false;
  }
}

// Check once for the user-facing action, then again under the write lock.
export function eligibleRevision(entry: LedgerEntry | null, key: RevisionKey): TrackedRevision {
  if (!entry?.semantic_sha256 || !entry.internet_message_id) throw new IcloudMailError("SEND_BLOCKED");
  if (entry.revision !== key.revision || entry.revision_state !== "current") {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
  if (entry.submission === "in_progress") throw new IcloudMailError("SEND_IN_PROGRESS");
  if (entry.submission === "uncertain") {
    throw new IcloudMailError("SEND_UNCERTAIN", { internet_message_id: entry.internet_message_id });
  }
  if (entry.submission !== "unattempted" && entry.submission !== "rejected") {
    throw new IcloudMailError("SEND_BLOCKED");
  }
  return {
    stable_id: key.stable_id, revision: entry.revision,
    semantic_sha256: entry.semantic_sha256, internet_message_id: entry.internet_message_id,
  };
}

function checkTracked(entry: LedgerEntry | null, expected: TrackedRevision): void {
  const current = eligibleRevision(entry, expected);
  if (current.semantic_sha256 !== expected.semantic_sha256 || current.internet_message_id !== expected.internet_message_id) {
    throw new IcloudMailError("DRAFT_CHANGED");
  }
}

export function createLedger(config: Config, _logger: Logger): Ledger {
  const storage = new Storage(config.stateDir);
  const account = () => config.requireAccount().accountId;
  const key = (id: StableMessageId) => createHash("sha256").update(account()).update("\0").update(id).digest("hex");

  // A deadline never clears an intent. Without local proof of completion,
  // a reused PID or denied probe conservatively keeps the slot occupied.
  function recover(db: DatabaseSync): void {
    const active = db.prepare("SELECT pid, id FROM attempts WHERE account=? AND state='in_progress'").get(account());
    if (!active) return;
    const pid = z.int().positive().parse(active.pid);
    if (interrupted.get(ledger) !== active.id) {
      if (pid === process.pid) return;
      try {
        process.kill(pid, 0);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
      }
    }
    requireOne(db.prepare("UPDATE attempts SET state='uncertain' WHERE id=? AND state='in_progress'")
      .run(z.string().parse(active.id)));
  }

  function read(db: DatabaseSync, id: StableMessageId): LedgerEntry | null {
    const result = db.prepare(`
      SELECT r.*, a.state, a.accepted_at, a.accepted, a.rejected, a.sent_copy FROM revisions r
      LEFT JOIN attempts a ON a.id=r.attempt AND a.account=r.account AND a.key=r.key AND a.revision=r.revision
      WHERE r.account=? AND r.key=?
    `).get(account(), key(id));
    if (!result) return null;
    const row = rowSchema.parse(result);
    if ((row.attempt === null) !== (row.state === null) ||
        (row.change_kind === null) !== (row.change_id === null)) {
      throw new IcloudMailError("SEND_BLOCKED");
    }
    const receipt = row.state === "accepted" || row.state === "partial" ? {
      state: row.state, accepted_at: z.iso.datetime().parse(row.accepted_at),
      accepted_count: z.int().positive().parse(row.accepted),
      rejected_count: z.int().nonnegative().parse(row.rejected),
      sent_copy: sentCopy.parse(row.sent_copy),
    } as const : null;
    return {
      revision: row.revision,
      revision_state: row.change_id !== null ? "blocked" : row.status,
      submission: row.state ?? (row.semantic ? "unattempted" : "unknown"),
      semantic_sha256: row.semantic, internet_message_id: row.message_id,
      attempt_id: row.attempt, receipt,
    };
  }

  function insert(db: DatabaseSync, saved: TrackedRevision, status: "current" | "blocked"): void {
    requireOne(db.prepare(`INSERT INTO revisions(account,key,revision,status,semantic,message_id)
      VALUES(?,?,?,?,?,?)`).run(account(), key(saved.stable_id), handleSchema("revision").parse(saved.revision),
      status, digest.parse(saved.semantic_sha256), generatedId.parse(saved.internet_message_id)));
  }

  function claim<K extends "edit" | "trash">(db: DatabaseSync, current: RevisionKey, kind: K): ChangeClaim<K> {
    const claim_id = randomUUID();
    requireOne(db.prepare(`UPDATE revisions SET change_kind=?,change_id=?
      WHERE account=? AND key=? AND revision=? AND change_id IS NULL AND status!='blocked'`)
      .run(kind, claim_id, account(), key(current.stable_id), current.revision));
    return { stable_id: current.stable_id, revision: current.revision, kind, claim_id };
  }

  function finish(db: DatabaseSync, change: ChangeClaim<"edit" | "trash">, status: "superseded" | "blocked" | null) {
    requireOne(db.prepare(`UPDATE revisions SET change_kind=NULL,change_id=NULL,status=coalesce(?,status)
      WHERE account=? AND key=? AND revision=? AND change_kind=? AND change_id=?`)
      .run(status, account(), key(change.stable_id), change.revision, change.kind, change.claim_id));
    if (status === null && change.kind === "trash") {
      // A fallback revision is scoped to the session that minted it.
      db.prepare("DELETE FROM revisions WHERE account=? AND key=? AND status='untracked'")
        .run(account(), key(change.stable_id));
    }
  }

  function binding(c: SubmissionClaim) {
    return [account(), key(c.stable_id), c.revision, c.attempt_id, c.envelope_sha256,
      c.wire_sha256, c.recipient_count, Date.parse(c.reserved_at), c.semantic_sha256, c.internet_message_id];
  }
  const match = `account=? AND key=? AND revision=? AND id=? AND envelope=? AND wire=?
    AND recipients=? AND reserved_ms=? AND EXISTS (SELECT 1 FROM revisions r
    WHERE r.attempt=attempts.id AND r.account=attempts.account AND r.key=attempts.key
    AND r.revision=attempts.revision AND r.semantic=? AND r.message_id=?)`;

  const ledger: Ledger = {
    async available() {
      try {
        return storage.transaction(db => { recover(db); return true; });
      } catch {
        return false;
      }
    },
    async lookup(id) {
      return storage.transaction(db => { recover(db); return read(db, id); });
    },
    async track(saved) {
      storage.transaction(db => insert(db, saved, "current"));
    },
    async claimEdit(current) {
      return storage.transaction(db => {
        checkTracked(read(db, current.stable_id), current);
        return claim(db, current, "edit");
      });
    },
    async completeEdit(change, replacement) {
      storage.transaction(db => {
        finish(db, change, "superseded");
        insert(db, replacement, "current");
      });
    },
    async blockEdit(change, replacement) {
      storage.transaction(db => {
        finish(db, change, "blocked");
        insert(db, replacement, "blocked");
      });
    },
    async claimTrash(current, state) {
      return storage.transaction(db => {
        recover(db);
        const entry = read(db, current.stable_id);
        if (!entry && state === "untracked") {
          requireOne(db.prepare("INSERT INTO revisions(account,key,revision,status) VALUES(?,?,?,'untracked')")
            .run(account(), key(current.stable_id), handleSchema("revision").parse(current.revision)));
        } else if (!entry || entry.revision_state !== state || entry.revision !== current.revision ||
            entry.submission === "uncertain" || entry.submission === "in_progress") {
          throw new IcloudMailError("DRAFT_CHANGED");
        }
        return claim(db, current, "trash");
      });
    },
    async completeTrash(change) {
      storage.transaction(db => finish(db, change, "blocked"));
    },
    async abortChange(change, outcome) {
      storage.transaction(db => finish(db, change, outcome === "uncertain" ? "blocked" : null));
    },
    async reserveSubmission(intent, nowMs) {
      return storage.transaction(db => {
        recover(db);
        checkTracked(read(db, intent.stable_id), intent);
        const active = db.prepare("SELECT 1 FROM attempts WHERE account=? AND state='in_progress'").get(account());
        if (active) throw new IcloudMailError("SEND_IN_PROGRESS");
        const recent = db.prepare(`SELECT count(*) AS n,min(reserved_ms) AS first
          FROM attempts WHERE account=? AND reserved_ms>?`).get(account(), nowMs - config.timeouts.sendWindowMs);
        if (Number(recent?.n) >= config.limits.sendAttempts) {
          throw new IcloudMailError("RATE_LIMITED", {
            retry_after_seconds: Math.ceil((Number(recent?.first) + config.timeouts.sendWindowMs - nowMs) / 1000),
          });
        }
        const attempt_id = randomUUID();
        requireOne(db.prepare(`INSERT INTO attempts
          (id,account,key,revision,reserved_ms,pid,envelope,wire,recipients,state)
          VALUES(?,?,?,?,?,?,?,?,?,'in_progress')`).run(attempt_id, account(), key(intent.stable_id),
          intent.revision, nowMs, process.pid, digest.parse(intent.envelope_sha256),
          digest.parse(intent.wire_sha256), z.int().min(1).max(config.limits.recipients).parse(intent.recipient_count)));
        requireOne(db.prepare("UPDATE revisions SET attempt=? WHERE account=? AND key=? AND revision=?")
          .run(attempt_id, account(), key(intent.stable_id), intent.revision));
        return { ...intent, attempt_id, reserved_at: new Date(nowMs).toISOString() };
      });
    },
    async recordSubmission(c, outcome) {
      storage.transaction(db => {
        const receipt = "accepted_count" in outcome ? outcome : null;
        if (receipt && (receipt.accepted_count + receipt.rejected_count !== c.recipient_count ||
          (receipt.state === "accepted") !== (receipt.rejected_count === 0))) {
          throw new IcloudMailError("SEND_BLOCKED");
        }
        requireOne(db.prepare(`UPDATE attempts SET state=?,accepted_at=?,accepted=?,rejected=?
          WHERE ${match} AND state='in_progress'`).run(outcome.state,
          receipt && z.iso.datetime().parse(receipt.accepted_at), receipt && z.int().positive().parse(receipt.accepted_count),
          receipt && z.int().nonnegative().parse(receipt.rejected_count), ...binding(c)));
      });
    },
    async claimFiling(c) {
      return storage.transaction(db => db.prepare(`UPDATE attempts SET filing=1
        WHERE ${match} AND state='accepted' AND filing=0 AND sent_copy!='verified'`)
        .run(...binding(c)).changes === 1);
    },
    async recordSentCopy(c, status) {
      storage.transaction(db => {
        requireOne(db.prepare(`UPDATE attempts SET sent_copy=? WHERE ${match} AND state IN ('accepted','partial')`)
          .run(sentCopy.parse(status), ...binding(c)));
      });
    },
    async close() {
      clearPreview(ledger);
      storage.close();
    },
  };
  return ledger;
}
