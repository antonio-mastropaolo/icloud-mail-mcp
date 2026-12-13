import { simpleParser } from "mailparser";
import { describe, expect, it, vi } from "vitest";
import { publicConfig, TIMEOUTS } from "../../../src/config.js";
import { IcloudMailError } from "../../../src/errors.js";
import { mintHandle, type SendReceipt } from "../../../src/types.js";
import { clockDate, openLedger, scenario, settings, start, user } from "./fixtures.js";

describe("authorization of a single saved revision", () => {
  it.each(["", "True", "1", "true ", "false"])("requires literal opt-in for both actions (%j)", async value => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    Object.assign(s.ctx, { config: publicConfig(settings(s.dir, user, value)) });
    await expect(s.prepare(key)).rejects.toMatchObject({ code: "SEND_DISABLED" });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "SEND_DISABLED" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it("requires authenticated SMTP, a form and a complete, sendable message", async () => {
    const s = scenario();
    const key = await s.create();
    Object.assign(s.submitter, { authenticated: false });
    await expect(s.prepare(key)).rejects.toMatchObject({ code: "SEND_BLOCKED" });
    Object.assign(s.submitter, { authenticated: true });
    s.approval.available = false;
    await expect(s.prepare(key)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    s.approval.available = true;
    const empty = await s.create({ subject: "No body" });
    await expect(s.prepare(empty)).rejects.toMatchObject({ code: "SEND_BLOCKED" });
    const long = await s.create({ to: ["review@example.com"], subject: "Hi", body: "a".repeat(8192) });
    await expect(s.prepare(long)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it("rejects invented approval fields, incomplete confirmations and tokens from a different key or session", async () => {
    const s = scenario();
    const key = await s.create();
    const other = await s.create();
    const { confirm } = await s.prepare(key);
    await expect(s.invoke("send_draft", { ...confirm, approved: true })).rejects.toThrow();
    await expect(s.invoke("send_draft", { ...confirm, action: "preview" })).rejects.toThrow();
    await expect(s.invoke("send_draft", { ...key, action: "confirm" })).rejects.toThrow();
    await expect(s.invoke("send_draft", { ...confirm, confirmation_token: mintHandle("confirmation") }))
      .rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    await expect(s.invoke("send_draft", { ...confirm, ...other })).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    const latest = await s.prepare(key);
    Object.assign(s.ctx, { ledger: openLedger(s.dir) });
    await expect(s.invoke("send_draft", latest.confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(s.approval.requestApproval).not.toHaveBeenCalled();
  });

  it("replaces earlier previews and consumes the token on wrong subject", async () => {
    const s = scenario();
    const key = await s.create();
    const stale = await s.prepare(key);
    const fresh = await s.prepare(key);
    await expect(s.invoke("send_draft", stale.confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    await expect(s.invoke("send_draft", { ...fresh.confirm, confirm_subject: fresh.confirm.confirm_subject + " " }))
      .rejects.toMatchObject({ code: "CONFIRM_SUBJECT_MISMATCH" });
    await expect(s.invoke("send_draft", fresh.confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(s.approval.requestApproval).not.toHaveBeenCalled();
  });

  it.each(["decline", "cancel", "unsupported"] as const)("fails closed on %s and consumes approval", async decision => {
    const s = scenario();
    const { confirm } = await s.prepare(await s.create());
    s.approval.requestApproval.mockResolvedValueOnce(decision);
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({
      code: decision === "unsupported" ? "CONFIRMATION_REQUIRED" : "CONFIRMATION_DECLINED",
    });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it("invalidates a form already on screen when a new preview replaces it", async () => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    s.approval.requestApproval.mockImplementationOnce(async () => {
      await s.prepare(key);
      return "accept";
    });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it("rechecks the Sent destination after approval before reserving a submission", async () => {
    const s = scenario();
    const { confirm } = await s.prepare(await s.create());
    const reserve = vi.spyOn(s.ledger, "reserveSubmission");
    s.approval.requestApproval.mockImplementationOnce(async () => {
      s.store.resolveFolder.mockRejectedValueOnce(new IcloudMailError("FOLDER_NOT_FOUND"));
      return "accept";
    });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "FOLDER_NOT_FOUND" });
    expect(reserve).not.toHaveBeenCalled();
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it("honors both the 5-minute token and 2-minute form deadlines", async () => {
    const s = scenario();
    const key = await s.create();
    const { confirm, data } = await s.prepare(key);
    expect(Date.parse(data.expires_at)).toBe(start + TIMEOUTS.previewMs);
    vi.mocked(s.ctx.now).mockReturnValue(start + TIMEOUTS.previewMs);
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });
    const next = await s.prepare(key);
    s.approval.requestApproval.mockImplementationOnce(async (_, options) => {
      expect(options?.deadlineMs).toBe(start + TIMEOUTS.previewMs + TIMEOUTS.approvalMs);
      vi.mocked(s.ctx.now).mockReturnValue(options!.deadlineMs!);
      return "accept";
    });
    await expect(s.invoke("send_draft", next.confirm)).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it.each(["before", "after"] as const)("revalidates Bcc %s the card", async when => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    const mutate = () => { s.lookup(key.draft_id).content.bcc = ["other@example.com"]; };
    if (when === "before") mutate();
    else s.approval.requestApproval.mockImplementationOnce(async () => { mutate(); return "accept"; });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "DRAFT_CHANGED" });
    expect(s.approval.requestApproval).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it("checks actual decoded file bytes even when the digest metadata is unchanged", async () => {
    const s = scenario();
    const key = await s.create({
      subject: "Files", body: "See attached", to: ["one@example.com"], attachments: [s.files[0]!.origin],
    });
    const { confirm, data } = await s.prepare(key);
    expect(data.preview.attachments[0]?.sha256).toBe(s.files[0]!.sha256);
    s.lookup(key.draft_id).content.attachments[0]!.bytes.fill(0);
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "DRAFT_CHANGED" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });
});

describe("submission and Sent filing", () => {
  it("consumes a single token atomically across simultaneous confirm calls", async () => {
    const s = scenario();
    const { confirm } = await s.prepare(await s.create());
    const calls = await Promise.allSettled([s.invoke("send_draft", confirm), s.invoke("send_draft", confirm)]);
    expect(calls.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(calls.find(result => result.status === "rejected")?.reason).toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(s.approval.requestApproval).toHaveBeenCalledOnce();
    expect(s.submitter.submit).toHaveBeenCalledOnce();
    expect(s.store.appendSent).toHaveBeenCalledOnce();
  });

  it("shows every review field, persists before SMTP and files the exact Bcc-free bytes once", async () => {
    const s = scenario();
    const key = await s.create();
    const id = s.lookup(key.draft_id).ref.stable_id;
    const { confirm, data } = await s.prepare(key);
    expect(s.submitter.submit).not.toHaveBeenCalled();
    const other = openLedger(s.dir);
    vi.mocked(s.submitter.submit).mockImplementationOnce(async (claim, message) => {
      expect(await other.lookup(id)).toMatchObject({ submission: "in_progress", attempt_id: claim.attempt_id });
      expect(message.envelope).toEqual({ from: user, to: ["one@example.com", "two@example.com", "private@example.com"] });
      return { state: "accepted", accepted_count: 3, rejected_count: 0, accepted_at: clockDate };
    });
    s.store.findSent.mockImplementationOnce(async () => {
      expect((await other.lookup(id))?.submission).toBe("accepted");
      return "missing";
    });
    const receipt = await s.invoke<SendReceipt>("send_draft", confirm);
    expect(receipt).toMatchObject({ state: "smtp_accepted", already_accepted: false, sent_copy: "verified" });
    const card = s.approval.requestApproval.mock.calls[0]![0];
    expect(card.fields[0].name).toBe("approve_send");
    expect(JSON.parse(card.summary)).toMatchObject(data.preview);
    expect(card.summary).not.toContain(data.confirmation_token);
    expect(s.store.findDraft).toHaveBeenCalledTimes(3);
    const filed = s.store.appendSent.mock.calls[0]![0];
    expect(filed.mime).toEqual(vi.mocked(s.submitter.submit).mock.calls[0]![1].wire);
    expect(filed.expected.bcc).toEqual([]);
    expect(filed.mime.toString()).not.toMatch(/^(?:Resent-)?Bcc:|private@example.com/im);
    const parsed = await simpleParser(filed.mime);
    expect(parsed.messageId).toBe(receipt.internet_message_id);
    expect(parsed.text).toBe(data.preview.body);
    Object.assign(s.ctx, { ledger: other });
    await expect(s.invoke("send_draft", confirm)).resolves.toMatchObject({ already_accepted: true, sent_copy: "verified" });
    expect(s.submitter.submit).toHaveBeenCalledOnce();
    expect(s.store.findDraft).toHaveBeenCalledTimes(3);
    expect(s.store.appendSent).toHaveBeenCalledOnce();
    expect(s.store.deleteDraftToTrash).not.toHaveBeenCalled();
  });

  it.each(["verified", "unverified"] as const)("observes provider filing without APPEND for %s", async status => {
    const s = scenario();
    const { confirm } = await s.prepare(await s.create());
    s.store.findSent.mockResolvedValueOnce(status);
    await expect(s.invoke("send_draft", confirm)).resolves.toMatchObject({ sent_copy: status });
    expect(s.store.appendSent).not.toHaveBeenCalled();
  });

  it("records partial results without filing or persisting any addresses", async () => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    vi.mocked(s.submitter.submit).mockResolvedValueOnce({
      state: "partial", accepted_count: 2, rejected_count: 1, accepted_at: clockDate,
      rejected_recipients: ["two@example.com"],
    });
    await expect(s.invoke("send_draft", confirm)).resolves.toMatchObject({
      state: "smtp_partial", accepted_count: 2, rejected_count: 1, rejected_recipients: ["two@example.com"],
    });
    const prior = await s.invoke<SendReceipt>("send_draft", key);
    expect(prior.already_accepted).toBe(true);
    expect(prior.rejected_recipients).toBeUndefined();
    expect(s.store.appendSent).not.toHaveBeenCalled();
    expect(s.submitter.submit).toHaveBeenCalledOnce();
  });

  it.each(["uncertain", "disconnect"] as const)("permanently blocks the revision after %s", async mode => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    if (mode === "uncertain") vi.mocked(s.submitter.submit).mockResolvedValueOnce({ state: "uncertain" });
    else vi.mocked(s.submitter.submit).mockRejectedValueOnce(new Error());
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "SEND_UNCERTAIN", effect: "unknown" });
    Object.assign(s.ctx, { ledger: openLedger(s.dir) });
    await expect(s.prepare(key)).rejects.toMatchObject({ code: "SEND_UNCERTAIN" });
    await expect(s.invoke("delete_draft", key)).rejects.toThrow();
    expect(s.store.findSent).not.toHaveBeenCalled();
    expect(s.submitter.submit).toHaveBeenCalledOnce();
  });

  it("a definite rejection needs a new preview and fresh consent", async () => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    vi.mocked(s.submitter.submit).mockResolvedValueOnce({ state: "rejected" });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "SEND_REJECTED" });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(s.submitter.submit).toHaveBeenCalledOnce();
    const next = await s.prepare(key);
    expect(next.confirm.confirmation_token).not.toBe(confirm.confirmation_token);
  });

  it("returns acceptance when receipt persistence fails, skips filing and keeps the reservation", async () => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    vi.spyOn(s.ledger, "recordSubmission").mockRejectedValueOnce(new Error());
    const receipt = await s.invoke<SendReceipt>("send_draft", confirm);
    expect(receipt.smtp_accepted).toBe(true);
    expect(receipt.warnings.join(" ")).toContain("receipt");
    expect(s.store.findSent).not.toHaveBeenCalled();
    await expect(s.prepare(key)).rejects.toMatchObject({ code: "SEND_UNCERTAIN" });
    expect(s.submitter.submit).toHaveBeenCalledOnce();
  });

  it.each(["append", "lookup", "ledger"] as const)("does not retry on failed Sent %s", async phase => {
    const s = scenario();
    const key = await s.create();
    const { confirm } = await s.prepare(key);
    if (phase === "append") s.store.appendSent.mockRejectedValueOnce(new Error());
    if (phase === "lookup") s.store.findSent.mockRejectedValueOnce(new Error());
    if (phase === "ledger") vi.spyOn(s.ledger, "claimFiling").mockRejectedValueOnce(new Error());
    const receipt = await s.invoke<SendReceipt>("send_draft", confirm);
    expect(receipt).toMatchObject({ smtp_accepted: true, sent_copy: "unverified" });
    await expect(s.invoke("send_draft", key)).resolves.toMatchObject({ already_accepted: true });
    expect(s.store.appendSent).toHaveBeenCalledTimes(phase === "append" ? 1 : 0);
    expect(s.submitter.submit).toHaveBeenCalledOnce();
  });

  it("never submits when the ledger rejects the reservation", async () => {
    const s = scenario();
    const { confirm } = await s.prepare(await s.create());
    vi.spyOn(s.ledger, "reserveSubmission").mockRejectedValueOnce(new IcloudMailError("SEND_IN_PROGRESS"));
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "SEND_IN_PROGRESS" });
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });
});
