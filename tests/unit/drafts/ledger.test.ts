import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { TIMEOUTS } from "../../../src/config.js";
import type { SubmissionIntent } from "../../../src/contracts.js";
import { mintHandle } from "../../../src/types.js";
import { clockDate, openLedger, stable, start, stateDir, user } from "./fixtures.js";

function intent(uid = 1): SubmissionIntent {
  return {
    stable_id: stable(uid), revision: mintHandle("revision"),
    internet_message_id: `<${randomUUID()}@example.com>`,
    semantic_sha256: "1".repeat(64), wire_sha256: "2".repeat(64),
    envelope_sha256: "3".repeat(64), recipient_count: 2,
  };
}

const accepted = { state: "accepted", accepted_count: 2, rejected_count: 0, accepted_at: clockDate } as const;

describe("private durable reservations", () => {
  it("leaves no empty database when loading SQLite fails and restores the warning handler", async () => {
    const dir = stateDir();
    const ledger = openLedger(dir);
    const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const load = vi.spyOn(process, "getBuiltinModule").mockImplementationOnce(() => {
      process.emitWarning("SQLite is an experimental feature", "ExperimentalWarning");
      process.emitWarning("Another warning", "ExperimentalWarning");
      throw new Error("Unavailable runtime module");
    });
    await expect(ledger.lookup(stable(1))).rejects.toMatchObject({
      code: "SEND_BLOCKED", service: "config", hint: expect.stringContaining("node:sqlite"),
    });
    expect(load).toHaveBeenCalledWith("node:sqlite");
    expect(process.emitWarning).toBe(emit);
    expect(emit).toHaveBeenCalledExactlyOnceWith("Another warning", "ExperimentalWarning");
    expect(existsSync(join(dir, "ledger.sqlite"))).toBe(false);
    expect(await openLedger(dir).available()).toBe(true);
  });

  it("scopes a tuple to its account, restricts file access and omits raw tuples, addresses and tokens", async () => {
    const dir = stateDir();
    const ledger = openLedger(dir);
    const record = intent();
    await ledger.track(record);
    const claim = await ledger.reserveSubmission(record, start);
    await ledger.recordSubmission(claim, { ...accepted, rejected_recipients: ["test@example.com"] } as typeof accepted);
    expect(await openLedger(dir, "other@example.com").lookup(record.stable_id)).toBeNull();
    const path = join(dir, "ledger.sqlite");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const data = readFileSync(path).toString("latin1");
    for (const hidden of [user, "test@example.com", "Drafts", record.stable_id, "synthetic"]) {
      expect(data).not.toContain(hidden);
    }
    expect(data).toContain(claim.wire_sha256);
    expect(data).toContain(claim.attempt_id);
  });

  it.each(["mode", "link", "corrupt", "journal"] as const)("refuses unsafe storage (%s)", async kind => {
    const dir = stateDir();
    const path = join(dir, "ledger.sqlite");
    if (kind === "mode") chmodSync(dir, 0o755);
    if (kind === "link") symlinkSync(join(dir, "other"), path);
    if (kind === "corrupt") writeFileSync(path, "invalid database", { mode: 0o600 });
    if (kind === "journal") symlinkSync(join(dir, "other"), path + "-journal");
    const ledger = openLedger(dir);
    expect(await ledger.available()).toBe(false);
    await expect(ledger.track(intent())).rejects.toMatchObject({ code: "SEND_BLOCKED" });
  });

  it("blocks conflicting edits, moves, attempts and stale claims across connections", async () => {
    const dir = stateDir();
    const ledger = openLedger(dir);
    const other = openLedger(dir);
    const a = intent(), b = intent(2);
    await ledger.track(a);
    await ledger.track(b);
    const edit = await ledger.claimEdit(a);
    await expect(other.reserveSubmission(a, start)).rejects.toThrow();
    await expect(other.claimTrash(a, "current")).rejects.toThrow();
    await expect(other.abortChange({ ...edit, claim_id: randomUUID() }, "no_effect")).rejects.toThrow();
    await ledger.abortChange(edit, "no_effect");
    const pending = await other.reserveSubmission(a, start);
    await expect(ledger.claimEdit(a)).rejects.toThrow();
    await expect(ledger.claimTrash(a, "current")).rejects.toThrow();
    await expect(ledger.reserveSubmission(b, start)).rejects.toMatchObject({ code: "SEND_IN_PROGRESS" });
    await expect(ledger.recordSubmission({ ...pending, wire_sha256: "f".repeat(64) }, accepted)).rejects.toThrow();
    await other.recordSubmission(pending, accepted);
    await expect(ledger.recordSubmission(pending, { state: "rejected" })).rejects.toThrow();
    expect(await ledger.claimFiling(pending)).toBe(true);
    expect(await other.claimFiling(pending)).toBe(false);
    await ledger.recordSentCopy(pending, "verified");
    await other.completeTrash(await other.claimTrash(a, "current"));
    expect((await ledger.lookup(a.stable_id))?.receipt).toEqual({ ...accepted, sent_copy: "verified" });
    await expect(ledger.reserveSubmission(a, start)).rejects.toThrow();
  });

  it("enforces a shared rolling limit, allowing a fresh reservation only when the first leaves the window", async () => {
    const dir = stateDir();
    const ledger = openLedger(dir);
    const record = intent();
    await ledger.track(record);
    for (let i = 0; i < 5; i++) {
      const claim = await ledger.reserveSubmission(record, start + i);
      await ledger.recordSubmission(claim, { state: "rejected" });
    }
    const other = openLedger(dir);
    await expect(other.reserveSubmission(record, start + TIMEOUTS.sendWindowMs - 1))
      .rejects.toMatchObject({ code: "RATE_LIMITED" });
    const claim = await other.reserveSubmission(record, start + TIMEOUTS.sendWindowMs);
    await other.recordSubmission(claim, { state: "uncertain" });
    await expect(ledger.reserveSubmission(record, start + 100 * TIMEOUTS.sendWindowMs))
      .rejects.toMatchObject({ code: "SEND_UNCERTAIN" });
  });

  it("does not treat a pending edit or Trash operation as completed after reopen", async () => {
    const dir = stateDir();
    const ledger = openLedger(dir);
    const record = intent();
    await ledger.track(record);
    await ledger.claimEdit(record);
    const external = { stable_id: stable(2), revision: mintHandle("revision") };
    await ledger.claimTrash(external, "untracked");
    await ledger.close();
    const other = openLedger(dir);
    expect((await other.lookup(record.stable_id))?.revision_state).toBe("blocked");
    expect((await other.lookup(external.stable_id))?.revision_state).toBe("blocked");
    await expect(other.reserveSubmission(record, start)).rejects.toThrow();
  });

  it("allows one worker to reserve and converts a crashed worker's unresolved intent to uncertain", async () => {
    const dir = stateDir();
    const ledger = openLedger(dir);
    const record = intent();
    await ledger.track(record);

    // Run the real ledger in separate processes. Exit immediately after
    // reservation, without recording any result or calling ledger.close().
    const { outputFiles } = await build({
      write: false, platform: "node", format: "cjs", bundle: true,
      stdin: { resolveDir: process.cwd(), contents: `
        import { createLedger } from "./src/drafts/ledger.ts";
        import { loadConfig, publicConfig } from "./src/config.ts";
        const ledger = createLedger(publicConfig(loadConfig({
          ICLOUD_STATE_DIR: ${JSON.stringify(dir)}, ICLOUD_EMAIL: "user@icloud.example",
          ICLOUD_APP_PASSWORD: "synthetic"
        })), {log() {}});
        ledger.reserveSubmission(${JSON.stringify(record)}, ${start})
          .then(() => process.exit(0), error =>
            process.exit(["SEND_BLOCKED", "SEND_IN_PROGRESS", "SEND_UNCERTAIN"].includes(error.code) ? 1 : 2));
      ` },
    });
    const path = join(dir, "worker.cjs");
    writeFileSync(path, outputFiles[0]!.contents, { mode: 0o600 });
    const worker = () => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [path], { env: {}, stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", code => resolve(code));
    });
    expect((await Promise.all([worker(), worker()])).sort()).toEqual([0, 1]);
    expect(await ledger.lookup(record.stable_id)).toMatchObject({ submission: "uncertain" });
    await expect(ledger.reserveSubmission(record, start)).rejects.toMatchObject({ code: "SEND_UNCERTAIN" });
    const next = intent(2);
    await ledger.track(next);
    await expect(ledger.reserveSubmission(next, start)).resolves.toMatchObject({ revision: next.revision });
  });
});
