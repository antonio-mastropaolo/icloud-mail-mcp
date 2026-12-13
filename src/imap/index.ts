import { LIMITS, type MailConfig } from "../config.js";
import type { Logger, MailStore } from "../contracts.js";
import type { FolderInfo, ListFoldersInput, MessageId } from "../types.js";
import { appendDraft, appendSent, findDraft, findSent, getDraft } from "./drafts.js";
import { attachmentPage, detail, download, readFile, record, source, type RecordData } from "./fetch.js";
import { fitsPage } from "./ids.js";
import { draftsPage, search, thread } from "./search.js";
import { Session, supports, type Operation } from "./session.js";
import { move, prepareMove, setFlags } from "./write.js";

async function listFolders(op: Operation, input: ListFoldersInput) {
  const limit = input.limit ?? LIMITS.pageDefault;
  const counts = input.include_counts ?? false;
  const all = op.directory.items;
  const page = op.handles.continuation<number>(["folders", limit, counts, all.map(f => f.folder_id)]);
  const items: FolderInfo[] = [];
  let index = input.cursor ? page.load(input.cursor) : 0;
  while (index < all.length && items.length < limit) {
    const item = { ...all[index]! };
    if (item.selectable && counts) {
      const status = await op.command(c => c.status(item.path, { messages: true, unseen: true }));
      if (status) {
        item.total = status.messages ?? null;
        item.unread = status.unseen ?? null;
      }
    }
    if (!fitsPage(items, item)) break;
    items.push(item);
    index++;
  }
  return { items, next_cursor: index < all.length ? page.save(index) : null };
}

function read<T>(op: Operation, id: MessageId, use: (data: RecordData) => T | Promise<T>) {
  return op.withMessage(id, false, async (selected, uid) => use(await record(op, selected, uid)));
}

export function createImapMailStore(config: MailConfig, logger: Logger): MailStore {
  const session = new Session(config, logger);
  return {
    status: options => session.run(options, "read", async op => {
      const { email } = config.requireAccount();
      const { roles } = op.directory;
      return {
        account_masked: email[0] + "***@" + email.split("@")[1], imap: "authenticated" as const, roles,
        can_move: supports(op.client, "MOVE") && !!roles.trash && !!roles.drafts,
        can_save_draft: !!roles.drafts, can_update_draft: !!roles.drafts,
      };
    }),
    listFolders: (input, options) => session.run(options, "read", op => listFolders(op, input)),
    resolveFolder: (key, options) => session.run(options, "read", op => op.folder(key)),
    searchMessages: (input, options) => session.run(options, "read", op => search(op, input)),
    getMessage: (input, options) => session.run(options, "read", op =>
      read(op, input.message_id, data => detail(op, data, input))),
    getThread: (input, options) => session.run(options, "read", op => thread(op, input)),
    listAttachments: (input, options) => session.run(options, "read", op =>
      read(op, input.message_id, data => attachmentPage(op, data, input))),
    downloadAttachment: (input, options) => session.run(options, "read", op => download(op, input)),
    fetchSource: (id, options) => session.run(options, "read", op => read(op, id, data => source(op, data))),
    readAttachment: (ref, options) => session.run(options, "read", op => readFile(op, ref)),
    setFlags: (id, change, options) => session.run(options, "write", op => setFlags(op, id, change)),
    prepareMove: (input, options) => session.run(options, "read", op => prepareMove(op, input)),
    moveMessage: (plan, options) => session.run(options, "write", op => move(op, plan)),
    resolveDraft: id => session.handles.resolveDraft(id),
    listDrafts: (input, options) => session.run(options, "read", op => draftsPage(op, input)),
    getDraft: (key, options) => session.run(options, "read", op => getDraft(op, key)),
    findDraft: (key, options) => session.run(options, "read", op => findDraft(op, key)),
    appendDraft: (input, options) => session.run(options, "write", op => appendDraft(op, input)),
    prepareDraftTrash: (key, options) => session.run(options, "read", op => prepareMove(op, key)),
    deleteDraftToTrash: (plan, options) => session.run(options, "write", op => move(op, plan)),
    findSent: (expected, options) => session.run(options, "filing", op => findSent(op, expected)),
    appendSent: (input, options) => session.run(options, "filing", op => appendSent(op, input)),
    close: () => session.close(),
  };
}
