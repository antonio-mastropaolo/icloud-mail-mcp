import { closeSync, constants, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { IcloudMailError } from "../errors.js";

// On early Node 22 releases loading the built-in emits one experimental
// warning. Filter just that synchronous load, leaving all other warnings and
// the process's warning listeners intact. Discovery never loads SQLite.
function sqliteDriver() {
  const emit = process.emitWarning;
  try {
    process.emitWarning = new Proxy(emit, {
      apply(target, receiver, args) {
        const [message, kind] = args;
        if (kind === "ExperimentalWarning" && typeof message === "string" && message.startsWith("SQLite ")) return;
        return Reflect.apply(target, receiver, args);
      },
    });
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (typeof sqlite?.DatabaseSync === "function") return sqlite.DatabaseSync;
  } catch {
    // Builds without SQLite can throw instead of returning undefined.
  } finally {
    process.emitWarning = emit;
  }
  throw new IcloudMailError("SEND_BLOCKED", { service: "config" });
}

// SQLite's rollback journal inherits the mode of the database. Create the
// database ourselves so it is never briefly world-readable, even with umask 0.
function privatePath(path: string, directory: boolean): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (stat.uid !== process.getuid?.() ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    (stat.mode & 0o7777) !== (directory ? 0o700 : 0o600))) {
    throw new IcloudMailError("SEND_BLOCKED");
  }
  return stat;
}

function prepareDirectory(dir: string): void {
  if (!process.getuid || dirname(dir) === dir) throw new IcloudMailError("SEND_BLOCKED");
  for (let path = dir; path !== dirname(path); path = dirname(path)) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new IcloudMailError("SEND_BLOCKED");
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  privatePath(dir, true);
}

const schema = `
  CREATE TABLE IF NOT EXISTS revisions (
    account TEXT NOT NULL, key TEXT NOT NULL, revision TEXT NOT NULL,
    status TEXT NOT NULL, semantic TEXT, message_id TEXT,
    change_kind TEXT, change_id TEXT, attempt TEXT,
    PRIMARY KEY (account, key), UNIQUE (account, revision), UNIQUE (account, message_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY, account TEXT NOT NULL, key TEXT NOT NULL, revision TEXT NOT NULL,
    reserved_ms INTEGER NOT NULL, pid INTEGER NOT NULL,
    envelope TEXT NOT NULL, wire TEXT NOT NULL, recipients INTEGER NOT NULL,
    state TEXT NOT NULL, accepted_at TEXT, accepted INTEGER, rejected INTEGER,
    filing INTEGER NOT NULL DEFAULT 0, sent_copy TEXT NOT NULL DEFAULT 'unverified',
    FOREIGN KEY (account, key) REFERENCES revisions(account, key)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_active ON attempts(account) WHERE state='in_progress';
  CREATE INDEX IF NOT EXISTS recent ON attempts(account, reserved_ms);
  PRAGMA user_version=1;
`;

/** No file, SQLite module or account access until the first transaction. */
export class Storage {
  private db?: DatabaseSync;
  private file?: Stats;
  private closed = false;
  private readonly dir: string;
  private readonly path: string;

  constructor(dir: string) {
    this.dir = resolve(dir);
    this.path = join(this.dir, "ledger.sqlite");
  }

  private open(): DatabaseSync {
    if (this.closed) throw new IcloudMailError("SEND_BLOCKED");
    if (!this.db) prepareDirectory(this.dir);
    if (!privatePath(this.dir, true)) throw new IcloudMailError("SEND_BLOCKED");
    privatePath(this.path + "-journal", false);
    for (const suffix of ["-wal", "-shm"]) {
      if (privatePath(this.path + suffix, false)) throw new IcloudMailError("SEND_BLOCKED");
    }
    const stat = privatePath(this.path, false);
    if (this.db) {
      if (!stat || stat.ino !== this.file?.ino || stat.dev !== this.file.dev) {
        throw new IcloudMailError("SEND_BLOCKED");
      }
      return this.db;
    }
    // Check runtime support before creating a database. Leaving an empty
    // file would make the next, SQLite-capable process see a corrupt ledger.
    const Driver = sqliteDriver();
    if (!stat) {
      closeSync(openSync(this.path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600));
    }
    this.file = privatePath(this.path, false);
    if (!this.file) throw new IcloudMailError("SEND_BLOCKED");
    const db = new Driver(this.path, { allowExtension: false });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=EXTRA");
      if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete" ||
          db.prepare("PRAGMA synchronous").get()?.synchronous !== 3 ||
          db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
        throw new IcloudMailError("SEND_BLOCKED");
      }
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0 && !stat) {
        db.exec("BEGIN IMMEDIATE;" + schema + "COMMIT");
      } else if (version !== 1) {
        throw new IcloudMailError("SEND_BLOCKED");
      }
      db.prepare("SELECT key, attempt FROM revisions LIMIT 0").get();
      db.prepare("SELECT id, state FROM attempts LIMIT 0").get();
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // All callbacks are synchronous. COMMIT must return successfully before the
  // caller can use a claim, and no IMAP, SMTP or approval crosses this boundary.
  transaction<T>(work: (db: DatabaseSync) => T): T {
    try {
      const db = this.open();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          this.close();
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof IcloudMailError) throw error;
      throw new IcloudMailError("SEND_BLOCKED");
    }
  }

  close(): void {
    this.closed = true;
    this.db?.close();
    this.db = undefined;
  }
}
