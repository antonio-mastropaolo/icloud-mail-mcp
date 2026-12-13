import { simpleParser } from "mailparser";
import { describe, expect, it, vi } from "vitest";
import { IcloudMailError } from "../../../src/errors.js";
import type { DraftDetail, DraftSummary, Page, SavedDraft, UpdatedDraft } from "../../../src/types.js";
import { mintHandle } from "../../../src/types.js";
import { attachment, message_id, scenario, user } from "./fixtures.js";

describe("draft composition", () => {
  it("round-trips literal UTF-8 subject, normalized body, Bcc and selected bytes in private MIME", async () => {
    const s = scenario();
    const selected = s.files[1]!;
    const subject = "  =?utf-8?B?SGk=?= " + "🐝".repeat(90);
    const key = await s.create({
      subject, body: "résumé\r\nlast line", bcc: ["Hidden@EXAMPLE.COM"], attachments: [selected.origin],
    });
    const { mime, expected } = s.store.appendDraft.mock.calls[0]![0];
    const parsed = await simpleParser(mime);
    expect(parsed.subject).toBe(subject);
    expect(parsed.text).toBe("résumé\nlast line");
    expect(parsed.messageId).toBe(expected.internet_message_id);
    expect(parsed.date?.toISOString()).toBe(expected.date);
    expect(parsed.bcc).toMatchObject({ value: [{ address: "Hidden@example.com" }] });
    expect(parsed.attachments[0]?.content).toEqual(selected.bytes);
    expect(parsed.html).toBe(false);
    expect(mime.toString()).not.toMatch(/(?<!\r)\n/);
    const draft = await s.invoke<DraftDetail>("get_draft", { draft_id: key.draft_id });
    expect(draft).toMatchObject({ ...key, revision_state: "current", submission: "unattempted" });
    const page = await s.invoke<Page<DraftSummary>>("list_drafts", {});
    expect(page.items[0]).toMatchObject(key);
    expect(JSON.stringify(page)).not.toContain("Hidden@");
    expect(s.submitter.submit).not.toHaveBeenCalled();
  });

  it.each([
    {}, { body: "   " }, { subject: "line\nBcc: other@example.com" }, { body: "\0" },
    { subject: "\ud800" }, { body: "a".repeat(50001) }, { to: ["Name <a@example.com>"] },
    { to: ["a@example.com"], bcc: ["A@EXAMPLE.COM"] }, { to: ["a@example.com,other@example.com"] },
    { cc: ["a@example.com"], to: Array.from({ length: 10 }, (_, i) => i + "@example.com") },
    { from: user }, { raw: "not allowed" }, { attachments: [{ path: "invalid" }] },
  ])("rejects empty, unsafe or out-of-policy input %# before APPEND", async input => {
    const s = scenario();
    await expect(s.invoke("create_draft", input)).rejects.toThrow();
    expect(s.store.appendDraft).not.toHaveBeenCalled();
  });

  it("rejects unsafe attachment metadata and duplicate selections", async () => {
    const s = scenario();
    const file = attachment("../local.txt");
    s.files.push(file);
    await expect(s.create({ attachments: [file.origin] })).rejects.toMatchObject({ code: "MIME_UNSUPPORTED" });
    await expect(s.create({ attachments: [file.origin, file.origin] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(s.store.appendDraft).not.toHaveBeenCalled();
  });

  it("prefers Reply-To, deduplicates reply-all and binds valid linkage, with quoting only by request", async () => {
    const s = scenario();
    const input = { message_id, body: "Answer" };
    const first = await s.invoke<SavedDraft>("reply_as_draft", input);
    expect(first.draft).toMatchObject({ cc: [], bcc: [], attachments: [], body: { text: "Answer" } });
    expect(first.warnings.join(" ")).toContain("Reply-To");
    s.source.subject = "Re: Question";
    const second = await s.invoke<SavedDraft>("reply_as_draft", { ...input, quote: true, reply_all: true });
    expect(second.draft).toMatchObject({
      to: [{ address: "target@example.com" }], cc: [{ address: "second@example.com" }],
      subject: "Re: Question", body: { text: "Answer\n\n> Old text\n> continues" },
    });
    const parsed = await simpleParser(s.store.appendDraft.mock.calls[1]![0].mime);
    expect(parsed.inReplyTo).toBe("<parent@example.com>");
    expect(parsed.references).toEqual(["<root@example.com>", "<parent@example.com>"]);
    s.source.reply_to.push({ address: "another@example.com", name: null });
    await expect(s.invoke("reply_as_draft", input)).rejects.toMatchObject({ code: "MIME_UNSUPPORTED" });
  });

  it("forwards only selected source files, excludes routing data and reports omissions", async () => {
    const s = scenario();
    const input = { message_id, to: ["new@example.com"], note: "For you" };
    await expect(s.invoke("forward_as_draft", { ...input, to: [] })).rejects.toThrow();
    await expect(s.invoke("forward_as_draft", { ...input, attachment_ids: [mintHandle("attachment")] }))
      .rejects.toMatchObject({ code: "STALE_ID" });
    const selected = s.files[1]!;
    const { draft, warnings } = await s.invoke<SavedDraft>("forward_as_draft", {
      ...input, attachment_ids: [selected.origin.attachment_id],
    });
    expect(draft.subject).toBe("Fwd: Question");
    expect(draft.body.text).toContain("For you\n\n---------- Forwarded message");
    expect(draft.body.text).toContain("From: sender@example.com");
    expect(draft.body.text).not.toContain("target@example.com");
    expect(draft.attachments).toMatchObject([{ filename: "second.txt" }]);
    expect(s.store.readAttachment).toHaveBeenCalledExactlyOnceWith(selected.origin, expect.anything());
    expect(warnings[0]).toContain("1");
  });

  it("returns the verified draft with unknown submission if tracking fails", async () => {
    const s = scenario();
    vi.spyOn(s.ledger, "track").mockRejectedValue(new Error());
    const saved = await s.invoke<SavedDraft>("create_draft", { body: "hello" });
    expect(saved.draft.submission).toBe("unknown");
    expect(saved.warnings).toHaveLength(1);
    const { draft_id, revision } = saved.draft;
    await expect(s.prepare({ draft_id, revision })).rejects.toMatchObject({ code: "SEND_BLOCKED" });
  });

  it("leaves a failed verification untracked", async () => {
    const s = scenario();
    const append = s.store.appendDraft.getMockImplementation()!;
    s.store.appendDraft.mockImplementationOnce(async request => {
      const saved = await append(request);
      saved.content.bcc = [];
      return saved;
    });
    await expect(s.create()).rejects.toMatchObject({ code: "DRAFT_SAVE_UNCERTAIN" });
    const page = await s.invoke<Page<DraftSummary>>("list_drafts", {});
    expect(page.items[0]).toMatchObject({ revision_state: "untracked", submission: "unknown" });
  });
});

describe("edits and disposal", () => {
  it("rejects no-ops, retains the original, and activates the verified replacement with omitted fields intact", async () => {
    const s = scenario();
    const key = await s.create({ to: ["to@example.com"], subject: "Hi", body: "a\nb", attachments: [s.files[0]!.origin] });
    const { confirm } = await s.prepare(key);
    await expect(s.invoke("update_draft", { ...key, patch: { body: "a\r\nb" } }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const updated = await s.invoke<UpdatedDraft>("update_draft", { ...key, patch: { body: "", subject: "New" } });
    expect(updated.changed_fields).toEqual(["subject", "body"]);
    expect(updated.draft).toMatchObject({ revision_state: "current", attachments: [{ filename: "first.txt" }] });
    expect(updated.draft.revision).not.toBe(key.revision);
    expect(updated.previous_draft_id).toBe(key.draft_id);
    expect(s.drafts.size).toBe(2);
    expect(s.store.deleteDraftToTrash).not.toHaveBeenCalled();
    await expect(s.invoke("get_draft", { draft_id: key.draft_id })).resolves.toMatchObject({ revision_state: "superseded" });
    await expect(s.invoke("send_draft", confirm)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    await s.invoke("delete_draft", key);
    expect(s.store.deleteDraftToTrash).toHaveBeenCalledOnce();
  });

  it("blocks both copies if the original changes during an edit", async () => {
    const s = scenario();
    const key = await s.create();
    const read = s.store.findDraft.getMockImplementation()!;
    s.store.findDraft.mockImplementationOnce(read).mockRejectedValueOnce(new IcloudMailError("DRAFT_CHANGED"));
    await expect(s.invoke("update_draft", { ...key, patch: { body: "changed" } }))
      .rejects.toMatchObject({ code: "DRAFT_UPDATE_PARTIAL", effect: "partial" });
    const page = await s.invoke<Page<DraftSummary>>("list_drafts", {});
    expect(page.items.map(row => row.revision_state)).toEqual(["blocked", "blocked"]);
    expect(s.store.deleteDraftToTrash).not.toHaveBeenCalled();
  });

  it("blocks an unresolved APPEND and never repeats the save", async () => {
    const s = scenario();
    const key = await s.create();
    s.store.appendDraft.mockRejectedValueOnce(new IcloudMailError("DRAFT_SAVE_UNCERTAIN"));
    await expect(s.invoke("update_draft", { ...key, patch: { subject: "next" } }))
      .rejects.toMatchObject({ code: "DRAFT_SAVE_UNCERTAIN" });
    expect(s.store.appendDraft).toHaveBeenCalledTimes(2);
    await expect(s.invoke("get_draft", { draft_id: key.draft_id })).resolves.toMatchObject({ revision_state: "blocked" });
  });

  it("requests fresh consent for an exact Trash move and blocks an ambiguous MOVE", async () => {
    const s = scenario();
    const key = await s.create();
    s.approval.requestApproval.mockResolvedValueOnce("decline");
    await expect(s.invoke("delete_draft", key)).rejects.toMatchObject({ code: "CONFIRMATION_DECLINED" });
    expect(s.store.deleteDraftToTrash).not.toHaveBeenCalled();
    const card = s.approval.requestApproval.mock.calls[0]![0];
    expect(card.fields[0].name).toBe("approve_move");
    expect(card.summary).toContain("private@example.com");
    expect(card.summary).toContain("Trash");
    s.store.deleteDraftToTrash.mockRejectedValueOnce(new IcloudMailError("MOVE_UNCERTAIN"));
    await expect(s.invoke("delete_draft", key)).rejects.toMatchObject({ code: "MOVE_UNCERTAIN" });
    await expect(s.invoke("delete_draft", key)).rejects.toMatchObject({ code: "DRAFT_CHANGED" });
    expect(s.store.deleteDraftToTrash).toHaveBeenCalledOnce();
  });
});
