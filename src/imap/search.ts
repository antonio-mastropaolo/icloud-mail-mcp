import type { FetchMessageObject, SearchObject } from "imapflow";
import { LIMITS } from "../config.js";
import type { StoredDraft } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import { parseHeaders } from "../mail/mime.js";
import { conversation, type ThreadNode } from "../mail/threads.js";
import type {
  FolderInfo, ListDraftsInput, MessageId, MessageSummary, Page, SearchInput, SearchPage, ThreadInput, ThreadView,
} from "../types.js";
import { internalDate, metadataQuery, peek, record, summary, type RecordData } from "./fetch.js";
import { fitsPage, validUid } from "./ids.js";
import type { Operation, Selection } from "./session.js";

type Bounds = Pick<SearchPage, "since" | "before">;
export function searchBounds(input: SearchInput, now = Date.now()): Bounds {
  if (input.since && input.before && input.since >= input.before) throw new IcloudMailError("INVALID_ARGUMENT");
  if (input.since || input.before) return { since: input.since ?? null, before: input.before ?? null };
  const today = new Date(now);
  today.setUTCDate(today.getUTCDate() + 1);
  const before = today.toISOString().slice(0, 10);
  today.setUTCDate(today.getUTCDate() - LIMITS.searchDefaultDays);
  return { since: today.toISOString().slice(0, 10), before };
}

export function searchQuery(input: SearchInput, bounds: Bounds, range: string, local = false): SearchObject {
  const query: SearchObject = { uid: range };
  if (bounds.since) query.since = bounds.since;
  if (bounds.before) query.before = bounds.before;
  // An explicit false generates a negative flag predicate. An undefined
  // property would also do so, so omit absent predicates entirely.
  if (input.unseen !== undefined) query.seen = !input.unseen;
  if (input.flagged !== undefined) query.flagged = input.flagged;
  for (const key of ["from", "to", "subject", "body"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!value.trim() || /[\p{Cc}\p{Cs}]/u.test(value) || Array.from(value.trim()).length > LIMITS.searchTermChars) {
      throw new IcloudMailError("INVALID_ARGUMENT");
    }
    if (!local) query[key] = value.trim();
  }
  return query;
}

export async function searchUids(op: Operation, query: SearchObject, min = 1, max = 0xffff_ffff) {
  const result = await op.command(c => c.search(query, { uid: true, strict: true }));
  if (!Array.isArray(result) || result.some(uid => !validUid(uid) || uid < min || uid > max)) {
    throw new IcloudMailError("SEARCH_UNSUPPORTED");
  }
  return [...new Set(result)].sort((a, b) => b - a);
}

function matches(data: RecordData, input: SearchInput, local: boolean) {
  // Flags may change while a UID waits on a continuation.
  if (input.unseen !== undefined && data.flags.has("\\seen") === input.unseen) return false;
  if (input.flagged !== undefined && data.flags.has("\\flagged") !== input.flagged) return false;
  if (local) {
    if (data.headers.headers_incomplete) throw new IcloudMailError("SEARCH_UNSUPPORTED");
    for (const key of ["from", "to", "subject"] as const) {
      const needle = input[key]?.trim().toLowerCase();
      if (!needle) continue;
      const value = key === "subject" ? data.headers.subject :
        data.headers[key].map(item => [item.name, item.address].join(" ")).join(", ");
      if (!value.toLowerCase().includes(needle)) return false;
    }
  }
  if (input.has_attachment === undefined) return true;
  const actual = data.structure?.hasAttachment;
  if (actual == null) throw new IcloudMailError("MIME_UNSUPPORTED");
  return actual === input.has_attachment;
}

type Scan = Bounds & {
  high: number; next: number; pending: number[]; local: boolean;
};

async function nextWindow(op: Operation, state: Scan, input: SearchInput, drafts: boolean) {
  const low = Math.max(1, state.next - LIMITS.searchWindowUids + 1);
  const range = low + ":" + state.next;
  const query = drafts ? { uid: range, draft: true, deleted: false } : searchQuery(input, state, range, state.local);
  try {
    state.pending = await searchUids(op, query, low, state.next);
  } catch (error) {
    if (!(error instanceof IcloudMailError && error.code === "SEARCH_UNSUPPORTED") || state.local ||
        input.body || !(input.from || input.to || input.subject)) throw error;
    state.local = true;
    state.pending = await searchUids(op, searchQuery(input, state, range, true), low, state.next);
  }
  state.next = low - 1;
}

async function batch(op: Operation, uids: number[], linksOnly = false) {
  const rows = new Map<number, FetchMessageObject>();
  if (uids.length) {
    const query = linksOnly ? {
      internalDate: true, headers: ["Message-ID", "In-Reply-To", "References"],
    } : metadataQuery;
    const result = await op.command(c => c.fetchAll(uids, query, { uid: true }));
    for (const row of result) {
      if (uids.includes(row.uid) && row.headers) rows.set(row.uid, row);
    }
  }
  return rows;
}

export async function search(op: Operation, input: SearchInput, drafts = false): Promise<SearchPage> {
  const folder = await op.folder(drafts ? "drafts" : input.folder ?? "inbox");
  const limit = input.limit ?? LIMITS.pageDefault;
  const snippet = input.snippet_chars ?? LIMITS.snippetDefaultChars;
  return op.select(folder, false, async selected => {
    const page = op.handles.continuation<Scan>([
      drafts ? "drafts" : "search", folder.folder_id, selected.validity, selected.epoch, input.folder ?? "inbox",
      limit, snippet, input.since, input.before, input.from, input.to, input.subject, input.body,
      input.unseen, input.flagged, input.has_attachment,
    ]);
    const high = selected.box.uidNext - 1;
    const state: Scan = input.cursor ? structuredClone(page.load(input.cursor)) : {
      ...(drafts ? { since: null, before: null } : searchBounds(input)),
      high, next: selected.box.exists ? high : 0, pending: [], local: false,
    };
    const items: MessageSummary[] = [];
    const reasons = new Set<string>();
    const fields = { folder_id: folder.folder_id, since: state.since, before: state.before, high_water_uid: String(state.high) };
    let scanned = 0;
    let windows = 0;
    scan: while (items.length < limit && scanned < LIMITS.searchCandidates) {
      if (!state.pending.length) {
        if (!state.next || windows >= LIMITS.searchWindows) break;
        await nextWindow(op, state, input, drafts);
        windows++;
        continue;
      }
      const group = state.pending.slice(0, Math.min(20, LIMITS.searchCandidates - scanned));
      const rows = await batch(op, group);
      for (const uid of group) {
        const row = rows.get(uid);
        scanned++;
        if (!row) {
          reasons.add("message_unavailable");
        } else {
          const data = await record(op, selected, uid, row);
          if (drafts ? data.flags.has("\\draft") && !data.flags.has("\\deleted") : matches(data, input, state.local)) {
            const item = await summary(op, data, snippet);
            // Draft results acquire a revision, status and two handles in the
            // ledger join. Reserve room for those fields on every record.
            const reserved = drafts ? { extra: " ".repeat(220 * (items.length + 1)) } : { ...fields, coverage: " ".repeat(256) };
            if (!fitsPage(items, item, reserved)) {
              reasons.add("result_limit");
              break scan;
            }
            items.push(item);
          }
        }
        state.pending.shift();
        if (items.length === limit) break scan;
      }
    }
    if (state.local) reasons.add("decoded_header_fallback");
    const more = !!state.pending.length || state.next > 0;
    if (more) reasons.add(scanned >= LIMITS.searchCandidates ? "candidate_limit" :
      !state.pending.length && windows === LIMITS.searchWindows ? "window_limit" : "page_limit");
    return {
      ...fields, items, scanned, reasons: [...reasons], partial: reasons.size > 0,
      next_cursor: more ? page.save(state) : null,
    };
  });
}

export async function draftsPage(op: Operation, input: ListDraftsInput): Promise<Page<StoredDraft<MessageSummary>>> {
  const { items, next_cursor } = await search(op, input, true);
  return { items: items.map(message => ({ ref: op.handles.draft(message.message_id), message })), next_cursor };
}

type ThreadState = {
  ids: MessageId[]; folders: FolderInfo[]; reasons: string[]; scanned: number; index: number;
};

async function threadCandidates(op: Operation, selected: Selection, anchor: MessageId | null,
  nodes: ThreadNode[], reasons: Set<string>) {
  const count = LIMITS.threadCandidatesPerFolder;
  const candidates = new Set<number>();
  const anchorUid = anchor ? Number(op.handles.identity(anchor).uid) : null;
  if (anchorUid) candidates.add(anchorUid);
  let high = selected.box.uidNext - 1;
  const limit = count + (anchor ? 1 : 0);
  for (let i = 0; i < LIMITS.searchWindows && high && selected.box.exists && candidates.size < limit; i++) {
    const low = Math.max(1, high - LIMITS.searchWindowUids + 1);
    for (const uid of await searchUids(op, { uid: low + ":" + high }, low, high)) {
      candidates.add(uid);
      if (candidates.size === limit) break;
    }
    high = low - 1;
  }
  if (selected.box.exists > candidates.size) reasons.add("thread_window");
  const uids = [...candidates];
  for (let start = 0; start < uids.length; start += 20) {
    const group = uids.slice(start, start + 20);
    const rows = await batch(op, group, true);
    for (const uid of group) {
      const row = rows.get(uid);
      if (!row?.headers) {
        if (uid === anchorUid) throw new IcloudMailError("NOT_FOUND");
        reasons.add("message_unavailable");
        continue;
      }
      const id = op.handles.message(selected.folder.path, selected.validity, uid);
      let headers;
      try {
        if (row.headers.length > 2) headers = await parseHeaders(row.headers);
      } catch (error) {
        if (!(error instanceof IcloudMailError && ["MIME_UNSUPPORTED", "LIMIT_EXCEEDED"].includes(error.code))) throw error;
      }
      if (headers?.headers_incomplete) headers = undefined;
      if (!headers) reasons.add("incomplete_headers");
      nodes.push({
        id, path: selected.folder.path, uid, date: internalDate(row),
        internet_message_id: headers?.internet_message_id ?? null,
        references: headers?.references ?? [], in_reply_to: headers?.in_reply_to ?? null,
      });
    }
  }
}

async function buildThread(op: Operation, anchor: MessageId, includeSent: boolean): Promise<ThreadState> {
  const nodes: ThreadNode[] = [];
  const reasons = new Set<string>();
  const folders: FolderInfo[] = [];
  let sticky = true;
  await op.withMessage(anchor, false, async selected => {
    sticky = !selected.nonSticky;
    folders.push(selected.folder);
    await threadCandidates(op, selected, anchor, nodes, reasons);
  });
  if (includeSent && sticky) {
    try {
      const sent = await op.folder("sent");
      if (folders[0]?.folder_id !== sent.folder_id) {
        await op.select(sent, false, async selected => {
          if (selected.nonSticky) reasons.add("sent_unavailable");
          else {
            await threadCandidates(op, selected, null, nodes, reasons);
            folders.push(sent);
          }
        });
      }
    } catch (error) {
      if (!(error instanceof IcloudMailError && ["FOLDER_NOT_FOUND", "PERMISSION_DENIED"].includes(error.code))) throw error;
      reasons.add("sent_unavailable");
    }
  } else if (includeSent) reasons.add("sent_unavailable");
  const graph = conversation(nodes, anchor);
  for (const reason of graph.reasons) reasons.add(reason);
  return { ids: graph.ids, folders, reasons: [...reasons], scanned: nodes.length, index: 0 };
}

export async function thread(op: Operation, input: ThreadInput): Promise<ThreadView> {
  const limit = input.limit ?? LIMITS.pageDefault;
  const snippet = input.snippet_chars ?? LIMITS.snippetDefaultChars;
  const includeSent = input.include_sent ?? true;
  const anchor = input.message_id;
  const page = op.handles.continuation<ThreadState>(["thread", anchor, includeSent, limit, snippet]);
  const state = input.cursor ? structuredClone(page.load(input.cursor)) : await buildThread(op, anchor, includeSent);
  if (input.cursor) await op.withMessage(anchor, false, (_, uid) => peek(op, uid, {}));
  const items: MessageSummary[] = [];
  const reasons = new Set(state.reasons);
  while (state.index < state.ids.length && items.length < limit) {
    const id = state.ids[state.index]!;
    try {
      const item = await op.withMessage(id, false, async (selected, uid) =>
        summary(op, await record(op, selected, uid), snippet));
      if (!fitsPage(items, item, { thread: " ".repeat(640) })) break;
      items.push(item);
    } catch (error) {
      if (id === anchor || !(error instanceof IcloudMailError && error.code === "NOT_FOUND")) throw error;
      reasons.add("message_unavailable");
    }
    state.index++;
  }
  return {
    items, next_cursor: state.index < state.ids.length ? page.save(state) : null,
    anchor_message_id: anchor, method: "references", window_per_folder: LIMITS.threadCandidatesPerFolder,
    folders: state.folders.map(folder => folder.folder_id), scanned: state.scanned,
    partial: reasons.size > 0, reasons: [...reasons],
  };
}

