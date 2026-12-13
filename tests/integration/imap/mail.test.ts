import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadConfig, publicConfig } from "../../../src/config.js";
import type { ApprovalGateway, ToolContext, ToolName } from "../../../src/contracts.js";
import { createLedger } from "../../../src/drafts/ledger.js";
import { createImapMailStore } from "../../../src/imap/index.js";
import { draftTools } from "../../../src/tools/drafts.js";
import { organizeTools } from "../../../src/tools/organize.js";
import { readTools } from "../../../src/tools/read.js";
import type {
  AccountStatus, AttachmentChunk, AttachmentMeta, DraftDetail, FolderInfo, MessageDetail,
  MoveResult, Page, SavedDraft, SearchPage, ThreadView, UpdatedDraft,
} from "../../../src/types.js";
import { file, imapFixture } from "../../support/imap.js";
import { email, host, logger, password } from "../../support/loopback.js";
import { invoke } from "../../support/tools.js";

const tools = [...readTools, ...organizeTools, ...draftTools];
const query = {
  since: "2026-03-10", before: "2026-03-11", from: "planner@example.com",
  subject: "Agenda", unseen: true, flagged: false,
};
const unexpectedSmtp = async (): Promise<never> => { throw new Error("Unexpected SMTP activity"); };

async function setup() {
  const fixture = await imapFixture();
  onTestFinished(() => fixture.close());
  const dir = mkdtempSync(resolve("tests/.imap-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({
    ICLOUD_EMAIL: email, ICLOUD_APP_PASSWORD: password, ICLOUD_STATE_DIR: dir,
    ICLOUD_IMAP_HOST: host, ICLOUD_IMAP_PORT: fixture.port, ICLOUD_IMAP_SECURE: "false",
    ICLOUD_SMTP_HOST: host,
  });
  const store = createImapMailStore(config, logger);
  onTestFinished(() => store.close());
  const ledger = createLedger(publicConfig(config), logger);
  onTestFinished(() => ledger.close());
  const requestApproval = vi.fn<ApprovalGateway["requestApproval"]>().mockResolvedValue("decline");
  const ctx: ToolContext = {
    config: publicConfig(config), store, logger, ledger, now: Date.now,
    approval: { available: true, requestApproval },
    submitter: { authenticated: false, probe: unexpectedSmtp, submit: unexpectedSmtp, async close() {} },
  };
  function call<T>(name: ToolName, input: object) {
    return invoke<T>(tools, ctx, name, input);
  }
  async function anchor() {
    const matches = await call<SearchPage>("search_messages", { ...query, has_attachment: true });
    expect(matches.items).toHaveLength(1);
    return { message_id: matches.items[0]!.message_id };
  }
  return { fixture, call, anchor, requestApproval, store };
}

it("discovers verified folders and pages a compound search without marking mail read", async () => {
  const { call, fixture } = await setup();
  const status = await call<AccountStatus>("account_status", { check_smtp: true });
  expect(status).toMatchObject({ imap: "authenticated", smtp: "disabled", can_move: true, send_ready: false });
  expect(status.account_masked).not.toContain(email);
  const { items } = await call<Page<FolderInfo>>("list_folders", { include_counts: true });
  expect(Object.fromEntries(items.map(folder => [folder.path, folder.role]))).toEqual({
    INBOX: "inbox", Drafts: "drafts", "Sent Messages": "sent",
    "Deleted Messages": "trash", Archive: "archive", Junk: "junk",
  });
  expect(items.find(item => item.role === "inbox")).toMatchObject({ folder_id: status.roles.inbox, total: 4 });
  const args = { ...query, limit: 1 };
  const first = await call<SearchPage>("search_messages", args);
  expect(first.items.map(item => item.subject)).toEqual(["Re: Agenda"]);
  expect(first.next_cursor).toBeTruthy();
  const second = await call<SearchPage>("search_messages", { ...args, cursor: first.next_cursor });
  expect(second.items.map(item => item.subject)).toEqual(["Agenda"]);
  expect(second.items[0]?.has_attachment).toBe(true);
  expect(fixture.messages("INBOX")[0]?.flags).not.toContain("\\Seen");
});

it("renders HTML offline, pages the body and follows header links instead of merging subjects", async () => {
  const { call, anchor, fixture } = await setup();
  const key = await anchor();
  const detail = await call<MessageDetail>("get_message", key);
  expect(detail).toMatchObject({ read: false, body: { source: "html", truncated: false } });
  expect(detail.body.text).toContain("Review the agenda together.");
  expect(detail.body.text).toContain("Room 12");
  expect(detail.body.text).not.toMatch(/tracker|ignore-this-script|<script>/i);
  const args = { ...key, max_chars: 24 };
  const first = await call<MessageDetail>("get_message", args);
  expect(first.body.next_body_cursor).toBeTruthy();
  const second = await call<MessageDetail>("get_message", { ...args, body_cursor: first.body.next_body_cursor });
  expect(first.body.text + second.body.text).toBe(detail.body.text);
  const thread = await call<ThreadView>("get_thread", key);
  expect(thread.method).toBe("references");
  expect(thread.items.map(item => item.subject)).toEqual(["Agenda", "Re: Agenda"]);
  expect(thread.items[0]?.message_id).toBe(key.message_id);
  for (const message of fixture.messages("INBOX").slice(0, 2)) expect(message.flags).not.toContain("\\Seen");
});

it("lists MIME parts and reassembles individually encoded chunks with a final SHA-256", async () => {
  const { call, anchor, fixture } = await setup();
  const key = await anchor();
  const parts = await call<Page<AttachmentMeta>>("list_attachments", key);
  expect(parts.items).toMatchObject([{ filename: "agenda.bin", content_type: "application/octet-stream", inline: false }]);
  const args = { ...key, attachment_id: parts.items[0]!.attachment_id, max_bytes: 5 };
  const first = await call<AttachmentChunk>("download_attachment", args);
  expect(first).toMatchObject({ offset_bytes: 0, length_bytes: 5, sha256: null });
  expect(first.next_cursor).toBeTruthy();
  const last = await call<AttachmentChunk>("download_attachment", { ...args, cursor: first.next_cursor });
  expect(last).toMatchObject({
    offset_bytes: 5, length_bytes: 4, next_cursor: null, sha256: createHash("sha256").update(file).digest("hex"),
  });
  expect(Buffer.concat([first, last].map(chunk => Buffer.from(chunk.data_base64, "base64")))).toEqual(file);
  expect(fixture.messages("INBOX")[0]?.flags).not.toContain("\\Seen");
  expect(fixture.commands).not.toContain("FETCH");
  expect(fixture.fetchItems).toContain("BODY.PEEK");
  expect(fixture.fetchItems.filter(item => /^(BODY|BINARY|RFC822(?:\.TEXT)?)$/.test(item))).toEqual([]);
});

it("verifies individual flag writes, no-ops and archive with a new handle", async () => {
  const { call, anchor, fixture, store } = await setup();
  const key = await anchor();
  expect(await call("flag", key)).toMatchObject({ changed: true, flagged: true, read: false });
  expect(await call("flag", key)).toMatchObject({ changed: false, flagged: true });
  expect(await call("mark", { ...key, read: true })).toMatchObject({ read: true, flagged: true });
  expect(await call("unflag", key)).toMatchObject({ read: true, flagged: false });
  expect(await call("mark", { ...key, read: false })).toMatchObject({ read: false });
  const moved = await call<MoveResult>("archive", key);
  expect(moved.old_message_id).toBe(key.message_id);
  expect(moved.new_message_id).not.toBe(key.message_id);
  expect(moved.new_folder_id).toBe((await store.resolveFolder("archive")).folder_id);
  expect((await store.getMessage({ message_id: moved.new_message_id })).subject).toBe("Agenda");
  await expect(store.getMessage(key)).rejects.toMatchObject({ code: expect.stringMatching(/^(STALE_ID|NOT_FOUND)$/) });
  expect(fixture.messages("Archive")).toHaveLength(1);
});

it("requires fresh Trash approval, then moves only the chosen UID and never expunges", async () => {
  const { call, anchor, fixture, requestApproval, store } = await setup();
  const key = await anchor();
  const trash = await store.resolveFolder("trash");
  const input = { ...key, destination_folder: trash.folder_id };
  await expect(call("move_message", input)).rejects.toMatchObject({ code: "CONFIRMATION_DECLINED" });
  expect(requestApproval.mock.calls[0]?.[0].fields[0].name).toBe("approve_move");
  expect(fixture.messages(trash.path)).toHaveLength(0);
  expect(fixture.messages("INBOX")).toHaveLength(4);
  requestApproval.mockResolvedValueOnce("accept");
  const result = await call<MoveResult>("move_message", input);
  expect(requestApproval).toHaveBeenCalledTimes(2);
  expect(result.new_folder_id).toBe(trash.folder_id);
  expect(fixture.messages(trash.path)).toHaveLength(1);
  expect(fixture.messages("INBOX")).toHaveLength(3);
  expect(fixture.messages("INBOX").some(item => item.flags.includes("\\Deleted"))).toBe(true);
  expect(fixture.commands.filter(command => command === "UID MOVE")).toHaveLength(1);
  expect(fixture.commands.filter(command => /EXPUNGE|CLOSE|COPY|STORE|DELETE/.test(command))).toEqual([]);
});

it("saves linked replies, keeps superseded drafts and disposes of just the approved copy", async () => {
  const { call, anchor, requestApproval, fixture } = await setup();
  const key = await anchor();
  const { draft } = await call<SavedDraft>("reply_as_draft", { ...key, body: "I can attend." });
  expect(draft.to.map(item => item.address)).toEqual(["planner@example.com"]);
  expect(draft.attachments).toEqual([]);
  expect(fixture.messages("Drafts")[0]?.raw).toMatch(/^In-Reply-To: <agenda-root@example\.com>/im);
  const old = { draft_id: draft.draft_id, revision: draft.revision };
  const replacement = await call<UpdatedDraft>("update_draft", { ...old, patch: { body: "Please send minutes." } });
  expect(replacement.draft.revision).not.toBe(old.revision);
  expect(fixture.messages("Drafts")).toHaveLength(2);
  const prior = await call<DraftDetail>("get_draft", { draft_id: old.draft_id });
  expect(prior.revision_state).toBe("superseded");
  await expect(call("delete_draft", old)).rejects.toMatchObject({ code: "CONFIRMATION_DECLINED" });
  expect(fixture.messages("Drafts")).toHaveLength(2);
  requestApproval.mockResolvedValueOnce("accept");
  await call("delete_draft", old);
  expect(fixture.messages("Deleted Messages")).toHaveLength(1);
  expect(fixture.messages("Drafts")).toHaveLength(1);
  expect(fixture.messages("Drafts")[0]?.raw).toContain(replacement.draft.internet_message_id);
});

it("copies only selected parts into a verified forward and leaves the source unread", async () => {
  const { call, anchor, fixture } = await setup();
  const key = await anchor();
  const parts = await call<Page<AttachmentMeta>>("list_attachments", key);
  const forward = await call<SavedDraft>("forward_as_draft", {
    ...key, to: ["reader@example.com"], attachment_ids: [parts.items[0]!.attachment_id],
  });
  expect(forward).toMatchObject({ sent: false, verified: true });
  expect(forward.draft.attachments.map(item => item.filename)).toEqual(["agenda.bin"]);
  expect(fixture.messages("INBOX")[0]?.flags).not.toContain("\\Seen");
  expect(fixture.messages("Sent Messages")).toHaveLength(0);
});
