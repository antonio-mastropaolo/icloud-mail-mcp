import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { onTestFinished, vi } from "vitest";
import { loadConfig, publicConfig } from "../../../src/config.js";
import type {
  ApprovalGateway, DraftContent, Logger, MailStore, MessageSource, ResolvedAttachment, Submitter,
  ToolContext, VerifiedDraft,
} from "../../../src/contracts.js";
import { createLedger } from "../../../src/drafts/ledger.js";
import { sha256 } from "../../../src/mail/content.js";
import { draftTools } from "../../../src/tools/drafts.js";
import { sendTools } from "../../../src/tools/send.js";
import {
  encodeMessageId, mintHandle, type DraftId, type DraftInput, type DraftKey, type FolderInfo,
  type FolderRole, type SavedDraft, type SendPreview,
} from "../../../src/types.js";

export const logger: Logger = { log() {} };
export const user = "user@icloud.example";
export const start = Date.UTC(2026, 8, 1);
export const clockDate = new Date(start).toISOString();
export function settings(dir: string, email = user, allow = "true") {
  return loadConfig({
    ICLOUD_EMAIL: email, ICLOUD_APP_PASSWORD: "synthetic", ICLOUD_ALLOW_SEND: allow,
    ICLOUD_STATE_DIR: dir, ICLOUD_SMTP_HOST: "127.0.0.1",
  });
}

export function stateDir() {
  const path = mkdtempSync(resolve("tests/unit/drafts/.state-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export function openLedger(dir: string, email = user) {
  const ledger = createLedger(publicConfig(settings(dir, email)), logger);
  onTestFinished(() => ledger.close());
  return ledger;
}

export const stable = (uid: number) => encodeMessageId({ folder: "Drafts", uidvalidity: "41", uid: String(uid) });
export const addr = (address: string) => ({ address, name: null });
export const message_id = mintHandle("message");
export function attachment(filename: string, text = "contents"): ResolvedAttachment {
  const bytes = Buffer.from(text);
  return {
    origin: { message_id, attachment_id: mintHandle("attachment") }, filename, bytes,
    size_bytes: bytes.length, content_type: "text/plain", sha256: sha256(bytes),
  };
}
function metadata(f: ResolvedAttachment) {
  return {
    attachment_id: f.origin.attachment_id, filename: f.filename,
    content_type: f.content_type, size_bytes: f.size_bytes, inline: false, metadata_incomplete: false,
  };
}

const folder = (role: FolderRole): FolderInfo => ({
  role, folder_id: mintHandle("folder"), path: role, selectable: true, total: null, unread: null, delimiter: "/",
});
export const folders = { drafts: folder("drafts"), sent: folder("sent"), trash: folder("trash") };

const defaults: DraftInput = {
  subject: "Review request", body: "First line\nSecond line", to: ["one@example.com"],
  cc: ["two@example.com"], bcc: ["private@example.com"],
};

function copy(c: DraftContent, uid: number): VerifiedDraft {
  return {
    ref: { stable_id: stable(uid), draft_id: mintHandle("draft"), untracked_revision: mintHandle("revision") },
    content: c, flags: ["\\draft", "\\seen"],
    message: {
      folder_id: folders.drafts.folder_id, message_id: mintHandle("message"), internal_date: clockDate,
      from: [addr(c.from)], reply_to: [], to: c.to.map(addr), cc: c.cc.map(addr), bcc: c.bcc.map(addr),
      subject: c.subject, internet_message_id: c.internet_message_id,
      headers_incomplete: false, flagged: false, read: true, attachments: c.attachments.map(metadata),
      body: { text: c.body, source: "plain", offset_chars: 0, truncated: false, next_body_cursor: null },
    },
  };
}

export function scenario() {
  const dir = stateDir();
  const ledger = openLedger(dir);
  const drafts = new Map<DraftId, VerifiedDraft>();
  const files = [attachment("first.txt"), attachment("second.txt", "selected")];
  const source: MessageSource = {
    message_id, folder_id: mintHandle("folder"), internal_date: clockDate, date: clockDate,
    from: [addr("sender@example.com")], reply_to: [addr("target@example.com")],
    to: [addr(user), addr("second@example.com")], cc: [addr("second@example.com"), addr("target@example.com")],
    subject: "Question", read: false, flagged: false, body: "Old text\r\ncontinues",
    headers_incomplete: false, attachments: files.map(metadata), internet_message_id: "<parent@example.com>",
    references: ["<root@example.com>"], in_reply_to: null,
  };
  function lookup(id: DraftId) {
    const item = drafts.get(id);
    if (!item) throw new Error("Fixture has no matching draft");
    return item;
  }
  const store = {
    resolveFolder: vi.fn<MailStore["resolveFolder"]>(async role => folders[role as keyof typeof folders]),
    fetchSource: vi.fn<MailStore["fetchSource"]>(async () => source),
    readAttachment: vi.fn<MailStore["readAttachment"]>(async ref =>
      files.find(f => f.origin.attachment_id === ref.attachment_id)!),
    resolveDraft: vi.fn<MailStore["resolveDraft"]>(id => lookup(id).ref),
    getDraft: vi.fn<MailStore["getDraft"]>(async key => lookup(key.draft_id)),
    findDraft: vi.fn<MailStore["findDraft"]>(async key => lookup(key.draft_id)),
    appendDraft: vi.fn<MailStore["appendDraft"]>(async ({ expected }) => {
      const saved = copy(expected, drafts.size + 1);
      drafts.set(saved.ref.draft_id, saved);
      return saved;
    }),
    listDrafts: vi.fn<MailStore["listDrafts"]>(async () => ({
      items: [...drafts.values()].map(({ ref, message: m }) => ({
        ref, message: {
          message_id: m.message_id, folder_id: m.folder_id, sender: m.from[0]!, subject: m.subject,
          read: true, flagged: false, has_attachment: !!m.attachments.length, internal_date: clockDate, clipped: false,
        },
      })),
      next_cursor: null,
    })),
    prepareDraftTrash: vi.fn<MailStore["prepareDraftTrash"]>(async key => {
      const { ref, message: m } = lookup(key.draft_id);
      return {
        ...key, kind: "draft", stable_id: ref.stable_id, message_id: m.message_id,
        source: folders.drafts, destination: folders.trash, subject: m.subject, sender: m.from[0]!,
        internal_date: clockDate, flags: ["\\Draft", "\\Seen"], recipients: { to: m.to, cc: m.cc, bcc: m.bcc },
      };
    }),
    deleteDraftToTrash: vi.fn<MailStore["deleteDraftToTrash"]>(async plan => ({
      old_message_id: plan.message_id, old_folder_id: plan.source.folder_id,
      new_message_id: mintHandle("message"), new_folder_id: plan.destination.folder_id,
    })),
    findSent: vi.fn<MailStore["findSent"]>(async () => "missing"),
    appendSent: vi.fn<MailStore["appendSent"]>(async () => "verified"),
  } satisfies Partial<MailStore>;
  const approval = {
    available: true, requestApproval: vi.fn<ApprovalGateway["requestApproval"]>(async () => "accept"),
  };
  const submitter: Submitter = {
    authenticated: true, async probe() {}, async close() {},
    submit: vi.fn<Submitter["submit"]>(async c => ({
      state: "accepted", accepted_at: clockDate, accepted_count: c.recipient_count, rejected_count: 0,
    })),
  };
  const ctx: ToolContext = {
    config: publicConfig(settings(dir)), store: store as unknown as MailStore,
    ledger, approval, submitter, logger, now: vi.fn(() => start),
  };
  async function invoke<T>(name: string, input: unknown): Promise<T> {
    const tool = [...draftTools, ...sendTools].find(tool => tool.name === name)!;
    const result = await tool.handler(tool.inputSchema.parse(input), ctx);
    return tool.outputSchema.parse(result) as T;
  }
  async function create(fields: DraftInput = defaults): Promise<DraftKey> {
    const { draft } = await invoke<SavedDraft>("create_draft", fields);
    return { draft_id: draft.draft_id, revision: draft.revision };
  }
  async function prepare(key: DraftKey) {
    const data = await invoke<SendPreview>("send_draft", key);
    return {
      data, confirm: { ...key, action: "confirm", confirmation_token: data.confirmation_token,
        confirm_subject: data.preview.subject },
    };
  }
  return { dir, ledger, ctx, store, submitter, approval, source, files, drafts, lookup, invoke, create, prepare };
}
