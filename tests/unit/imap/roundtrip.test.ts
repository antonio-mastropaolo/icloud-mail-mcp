import { ImapFlow } from "imapflow";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { DraftContent, SentContent } from "../../../src/contracts.js";
import { buildMime } from "../../../src/drafts/compose.js";
import { createImapMailStore } from "../../../src/imap/index.js";
import { mintHandle } from "../../../src/types.js";
import { imapFixture } from "../../support/imap.js";
import { email, host, logger, password } from "../../support/loopback.js";

async function setup() {
  const fixture = await imapFixture();
  onTestFinished(() => fixture.close());
  const config = loadConfig({
    ICLOUD_EMAIL: email, ICLOUD_APP_PASSWORD: password,
    ICLOUD_IMAP_HOST: host, ICLOUD_IMAP_PORT: fixture.port, ICLOUD_IMAP_SECURE: "false",
  });
  const store = createImapMailStore(config, logger);
  onTestFinished(() => store.close());
  return { fixture, store };
}

const content: DraftContent = {
  from: email, to: ["to@example.com"], cc: ["cc@example.com"], bcc: ["private@example.com"],
  subject: "☃ Meeting", body: "First line\nSecond 🐈 line", attachments: [],
  date: "2026-03-12T00:00:00.000Z", internet_message_id: "<abcdef1234567890@example.com>",
  references: ["<agenda-root@example.com>"], in_reply_to: "<agenda-root@example.com>",
};

it("verifies the private draft, reopens it by ID, then moves that draft only", async () => {
  const { store, fixture } = await setup();
  const revision = mintHandle("revision");
  const saved = await store.appendDraft({ expected: content, mime: await buildMime(content, true), revision });
  const key = { draft_id: saved.ref.draft_id, revision };
  expect(saved.content).toEqual(content);
  expect(saved.message.bcc.map(a => a.address)).toEqual(content.bcc);
  expect((await store.findDraft(key)).content).toEqual(content);
  const first = await store.getDraft({ ...key, max_chars: 8 });
  const rest = await store.getDraft({ ...key, max_chars: 8, body_cursor: first.message.body.next_body_cursor! });
  expect(rest.message.body.offset_chars).toBe(8);
  expect((await store.listDrafts({})).items[0]?.ref).toEqual(saved.ref);
  const id = saved.message.message_id;
  expect(await store.getMessage({ message_id: id })).not.toHaveProperty("bcc");
  const trash = await store.resolveFolder("trash");
  await expect(store.prepareMove({ message_id: id, destination_folder: trash.folder_id }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const plan = await store.prepareDraftTrash(key);
  expect(plan.recipients.bcc).toEqual(saved.message.bcc);
  const result = await store.deleteDraftToTrash(plan);
  expect(result.new_folder_id).toBe(trash.folder_id);
  expect(fixture.messages("Drafts")).toHaveLength(0);
  expect(fixture.messages(trash.path)).toHaveLength(1);
  expect(store.resolveDraft(key.draft_id)).toEqual(saved.ref);
  await expect(store.findDraft(key)).rejects.toMatchObject({ code: "STALE_ID" });
});

it("revalidates a selected part, compares its hash and files the Bcc-free copy", async () => {
  const { store, fixture } = await setup();
  const search = await store.searchMessages({ since: "2026-03-10", has_attachment: true, snippet_chars: 0 });
  const message_id = search.items[0]!.message_id;
  const source = await store.fetchSource(message_id);
  const file = await store.readAttachment({ message_id, attachment_id: source.attachments[0]!.attachment_id });
  const expected = { ...content, attachments: [file] };
  const saved = await store.appendDraft({ expected, mime: await buildMime(expected, true), revision: mintHandle("revision") });
  expect(saved.content.attachments[0]).toMatchObject({ filename: file.filename, bytes: file.bytes, sha256: file.sha256 });
  const sent: SentContent = { ...expected, bcc: [] };
  expect(await store.findSent(sent)).toBe("missing");
  expect(await store.appendSent({ mime: await buildMime(sent, false), expected: sent })).toBe("verified");
  expect(await store.findSent(sent)).toBe("verified");
  expect(fixture.messages("Sent Messages")[0]?.raw).not.toContain("private@example.com");
  expect(fixture.commands.filter(cmd => cmd === "APPEND")).toHaveLength(2);
});

it("does not repeat an APPEND when canonical read-back differs", async () => {
  const { store, fixture } = await setup();
  const mime = await buildMime(content, true);
  await expect(store.appendDraft({ expected: { ...content, bcc: [] }, mime, revision: mintHandle("revision") }))
    .rejects.toMatchObject({ code: "DRAFT_SAVE_UNCERTAIN", effect: "unknown" });
  expect(fixture.commands.filter(cmd => cmd === "APPEND")).toHaveLength(1);
});

it("reconciles an APPEND that lost its reply by reading new UIDs and never appending again", async () => {
  const { store, fixture } = await setup();
  const append = ImapFlow.prototype.append;
  vi.spyOn(ImapFlow.prototype, "append").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    await append.call(this, ...args);
    this.close();
    throw Object.assign(new Error(), { code: "EConnectionClosed" });
  });
  const saved = await store.appendDraft({ expected: content, mime: await buildMime(content, true), revision: mintHandle("revision") });
  expect(saved.content).toEqual(content);
  expect(fixture.commands.filter(cmd => cmd === "APPEND")).toHaveLength(1);
});

it("does not enter ImapFlow's COPY fallback when MOVE is absent", async () => {
  const { store, fixture } = await setup();
  const list = ImapFlow.prototype.list;
  vi.spyOn(ImapFlow.prototype, "list").mockImplementation(async function (this: ImapFlow, ...args) {
    this.capabilities.delete("MOVE");
    return list.call(this, ...args);
  });
  const archive = await store.resolveFolder("archive");
  const item = (await store.searchMessages({ since: "2026-03-10", snippet_chars: 0 })).items[0]!;
  await expect(store.prepareMove({ ...item, destination_folder: archive.folder_id }))
    .rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  expect(fixture.commands.some(cmd => /COPY|MOVE|EXPUNGE|STORE|CLOSE/.test(cmd))).toBe(false);
});

it("verifies the unique new destination UID by source hash if COPYUID is missing", async () => {
  const { store, fixture } = await setup();
  const move = ImapFlow.prototype.messageMove;
  vi.spyOn(ImapFlow.prototype, "messageMove").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    const result = await move.call(this, ...args);
    return result && { path: result.path, destination: result.destination };
  });
  const archive = await store.resolveFolder("archive");
  const item = (await store.searchMessages({ since: "2026-03-10", snippet_chars: 0 })).items[0]!;
  const plan = await store.prepareMove({ ...item, destination_folder: archive.folder_id });
  const moved = await store.moveMessage(plan);
  expect(moved.new_folder_id).toBe(archive.folder_id);
  expect(fixture.commands.filter(cmd => cmd === "UID MOVE")).toHaveLength(1);
  await expect(store.moveMessage(plan)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
});

it("refuses a changed Trash review before issuing MOVE", async () => {
  const { store, fixture } = await setup();
  const message = (await store.searchMessages({ since: "2026-03-10", snippet_chars: 0 })).items[0]!;
  const trash = await store.resolveFolder("trash");
  const plan = await store.prepareMove({ message_id: message.message_id, destination_folder: trash.folder_id });
  await store.setFlags(message.message_id, { flagged: true });
  await expect(store.moveMessage(plan)).rejects.toMatchObject({ code: "STALE_ID" });
  expect(fixture.commands).not.toContain("UID MOVE");
});

it("falls back to decoded headers after a server refusal, without weakening body queries", async () => {
  const { store } = await setup();
  const search = vi.spyOn(ImapFlow.prototype, "search").mockResolvedValueOnce(false);
  const page = await store.searchMessages({ since: "2026-03-10", subject: "Re: Agenda", snippet_chars: 0 });
  expect(page.reasons).toContain("decoded_header_fallback");
  expect(page.items.map(item => item.subject)).toEqual(["Re: Agenda"]);
  search.mockResolvedValueOnce(false);
  await expect(store.searchMessages({ body: "unavailable" })).rejects.toMatchObject({ code: "SEARCH_UNSUPPORTED" });
});

it("pins the high-water UID across empty windows and resumes at the first unexamined UID", async () => {
  const { store } = await setup();
  const open = ImapFlow.prototype.mailboxOpen;
  vi.spyOn(ImapFlow.prototype, "mailboxOpen").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    const box = await open.call(this, ...args);
    box.uidNext += 2000;
    return box;
  });
  const args = { since: "2026-03-10", limit: 1, snippet_chars: 0 };
  const first = await store.searchMessages(args);
  expect(first).toMatchObject({ high_water_uid: "2004", items: [], scanned: 0, partial: true });
  expect(first.next_cursor).toBeTruthy();
  const cursor = first.next_cursor!;
  await expect(store.searchMessages({ ...args, cursor, flagged: false })).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  const second = await store.searchMessages({ ...args, cursor });
  expect(second.high_water_uid).toBe(first.high_water_uid);
  expect(second.items).toHaveLength(1);
  expect(second.items[0]).not.toHaveProperty("snippet");
});

it("invalidates references before fetching UIDs from a replacement mailbox generation", async () => {
  const { store, fixture } = await setup();
  const page = await store.searchMessages({ since: "2026-03-10", limit: 1, snippet_chars: 0 });
  const open = ImapFlow.prototype.mailboxOpen;
  vi.spyOn(ImapFlow.prototype, "mailboxOpen").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    const box = await open.call(this, ...args);
    box.uidValidity += 1n;
    return box;
  });
  const count = fixture.commands.filter(cmd => cmd === "UID FETCH").length;
  await expect(store.getMessage(page.items[0]!)).rejects.toMatchObject({ code: "STALE_ID" });
  expect(fixture.commands.filter(cmd => cmd === "UID FETCH")).toHaveLength(count);
  await expect(store.searchMessages({ since: "2026-03-10", limit: 1, snippet_chars: 0, cursor: page.next_cursor! }))
    .rejects.toMatchObject({ code: "INVALID_CURSOR" });
});

it("checks cancellation before connecting and retries a transient read only once", async () => {
  const { store, fixture } = await setup();
  const controller = new AbortController();
  controller.abort();
  await expect(store.status({ signal: controller.signal })).rejects.toMatchObject({ code: "TIMEOUT" });
  expect(fixture.commands).toEqual([]);
  const list = vi.spyOn(ImapFlow.prototype, "list").mockRejectedValue(Object.assign(new Error(), { code: "ECONNRESET" }));
  await expect(store.status()).rejects.toMatchObject({ code: "UNAVAILABLE", retryable: true });
  expect(list).toHaveBeenCalledTimes(2);
});

it("keeps UTF-8 filenames, whitespace, and a trailing newline through a private save", async () => {
  const { store } = await setup();
  const page = await store.searchMessages({ since: "2026-03-10", has_attachment: true, snippet_chars: 0 });
  const { message_id } = page.items[0]!;
  const part = (await store.listAttachments({ message_id })).items[0]!;
  const original = await store.readAttachment({ message_id, attachment_id: part.attachment_id });
  const expected = {
    ...content, subject: "  Two spaces and a ☃", body: "abc   \n",
    attachments: [{ ...original, filename: "日本語.pdf" }],
  };
  const mime = await buildMime(expected, true);
  const saved = await store.appendDraft({ expected, mime, revision: mintHandle("revision") });
  expect(saved.content.body).toBe(expected.body);
  expect(saved.content.subject).toBe(expected.subject);
  expect(saved.message.attachments[0]?.filename).toBe("日本語.pdf");
});

it("ignores a guessed APPEND UID and rejects two exact candidates in the new UID window", async () => {
  const { store } = await setup();
  const append = ImapFlow.prototype.append;
  vi.spyOn(ImapFlow.prototype, "append").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    const result = await append.call(this, ...args);
    return result && { destination: result.destination, uid: 99 };
  });
  const mime = await buildMime(content, true);
  const first = await store.appendDraft({ expected: content, mime, revision: mintHandle("revision") });
  expect(first.content).toEqual(content);
  vi.spyOn(ImapFlow.prototype, "append").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    const result = await append.call(this, ...args);
    // Simulate an independent client creating an identical copy.
    await append.call(this, ...args);
    return result && { destination: result.destination };
  });
  await expect(store.appendDraft({ expected: content, mime, revision: mintHandle("revision") }))
    .rejects.toMatchObject({ code: "DRAFT_SAVE_UNCERTAIN" });
});

it("does not issue a second Sent APPEND on observing a late provider copy", async () => {
  const { store, fixture } = await setup();
  const expected: SentContent = { ...content, bcc: [] };
  const request = { expected, mime: await buildMime(expected, false) };
  expect(await store.appendSent(request)).toBe("verified");
  expect(await store.appendSent(request)).toBe("verified");
  expect(fixture.commands.filter(cmd => cmd === "APPEND")).toHaveLength(1);
});

it("latches a permanent authentication refusal and does not retry it", async () => {
  const { store } = await setup();
  const connect = vi.spyOn(ImapFlow.prototype, "connect").mockRejectedValueOnce(
    Object.assign(new Error(), { responseStatus: "NO", authenticationFailed: true }));
  await expect(store.status()).rejects.toMatchObject({ code: "AUTH_FAILED", retryable: false });
  await expect(store.status()).rejects.toMatchObject({ code: "AUTH_FAILED" });
  expect(connect).toHaveBeenCalledTimes(1);
});

it("removes a canceled queue waiter without disturbing the active connection", async () => {
  const { store } = await setup();
  let unblock!: () => void;
  const paused = new Promise<void>(resolve => { unblock = resolve; });
  const list = ImapFlow.prototype.list;
  vi.spyOn(ImapFlow.prototype, "list").mockImplementationOnce(async function (this: ImapFlow, ...args) {
    await paused;
    return list.call(this, ...args);
  });
  const active = store.status();
  const controller = new AbortController();
  const canceled = store.status({ signal: controller.signal });
  const waiting = Array.from({ length: 7 }, () => store.status());
  await expect(store.status()).rejects.toMatchObject({ code: "BUSY" });
  controller.abort();
  await expect(canceled).rejects.toMatchObject({ code: "TIMEOUT" });
  waiting.push(store.status());
  unblock();
  const results = await Promise.all([active, ...waiting]);
  expect(new Set(results.map(status => status.roles.inbox)).size).toBe(1);
});
