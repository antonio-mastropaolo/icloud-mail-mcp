import type { ListResponse } from "imapflow";
import { expect, it } from "vitest";
import { LIMITS, TIMEOUTS } from "../../../src/config.js";
import { Directory } from "../../../src/imap/folders.js";
import { fitsPage, Handles } from "../../../src/imap/ids.js";
import { searchBounds, searchQuery } from "../../../src/imap/search.js";
import { imapError } from "../../../src/imap/session.js";
import { readTools } from "../../../src/tools/read.js";
import { handleSchema, mintHandle } from "../../../src/types.js";

function folder(path: string, flag?: string, source?: ListResponse["specialUseSource"]): ListResponse {
  return {
    name: path, path, pathAsListed: path, delimiter: "/", listed: true, subscribed: true,
    parent: [], parentPath: "", flags: new Set(flag && source !== "name" ? [flag] : []),
    specialUse: flag, specialUseSource: source,
  };
}

it("preserves exact personal paths, treats INBOX specially and rejects inferred and conflicting roles", () => {
  const handles = new Handles();
  const list = [
    folder("INBOX"), folder("Sent Messages", "\\Sent", "name"), folder("Deleted Messages", "\\Trash", "extension"),
    folder("shared/Trash", "\\Trash", "extension"), folder("Drafts", "\\Drafts", "extension"),
    folder("drafts"), folder("Archive", "\\Archive", "extension"), folder("Other Archive", "\\Archive"),
  ];
  const directory = new Directory(list, handles, {
    personal: [{ prefix: "", delimiter: "/" }], other: false, shared: [{ prefix: "shared/", delimiter: "/" }],
  });
  expect(directory.roles).toEqual({
    inbox: handles.folder("INBOX"), trash: handles.folder("Deleted Messages"), drafts: handles.folder("Drafts"),
  });
  expect(directory.items.map(item => item.path)).toEqual([
    "Archive", "Deleted Messages", "Drafts", "INBOX", "Other Archive", "Sent Messages", "drafts",
  ]);
  expect(() => directory.resolve("archive")).toThrowError(expect.objectContaining({ code: "FOLDER_NOT_FOUND" }));
  expect(() => directory.resolve(handles.folder("drafts"), true)).toThrow();
  const duplicate = folder("Double", "\\Sent", "extension");
  duplicate.flags.add("\\Trash");
  expect(new Directory([duplicate], handles).roles).toEqual({});
});

it("scopes each stable UID tuple to one store and refuses stale, moved or nonsticky references", () => {
  const one = new Handles();
  const two = new Handles();
  one.observe("INBOX", "123");
  const id = one.message("INBOX", "123", 42);
  expect(one.message("INBOX", "123", 42)).toBe(id);
  expect(one.identity(id)).toEqual({ folder: "INBOX", uidvalidity: "123", uid: "42" });
  expect(two.message("INBOX", "123", 42)).not.toBe(id);
  expect(() => two.identity(id)).toThrow();
  const draft = one.draft(id);
  expect(handleSchema("message").safeParse(draft.draft_id).success).toBe(false);
  const part = one.part(id, "2", "structure");
  one.observe("INBOX", "124");
  expect(() => one.identity(id)).toThrow();
  expect(() => one.resolvePart(id, part)).toThrow();
  expect(one.resolveDraft(draft.draft_id)).toEqual(draft);
  expect(() => one.liveMessage(draft)).toThrow();
  const selection = {};
  one.observe("Drafts", "1", selection);
  const item = one.message("Drafts", "1", 1);
  one.observe("Drafts", "1", selection);
  expect(one.identity(item).folder).toBe("Drafts");
  one.observe("Drafts", "1", {});
  expect(() => one.identity(item)).toThrow();
  expect(() => one.message("INBOX", "124", 0)).toThrow();
});

it("expires part-bound continuations early and binds each cursor to its tool and arguments", () => {
  let now = 0;
  const handles = new Handles(() => now);
  const message = handles.message("INBOX", "10", 7);
  const other = handles.message("INBOX", "10", 8);
  const part = handles.part(message, "2", "structure");
  const link = handles.resolvePart(message, part);
  expect(() => handles.resolvePart(other, part)).toThrow();
  const page = handles.continuation<number>(["download", message, part, 20]);
  const cursor = page.save(20, link.expires);
  expect(page.load(cursor)).toBe(20);
  expect(() => handles.continuation(["download", message, part, 10]).load(cursor)).toThrow();
  expect(() => handles.continuation(["search", message, part, 20]).load(cursor)).toThrow();
  const ordinary = page.save(40);
  now += TIMEOUTS.attachmentMs;
  expect(() => handles.resolvePart(message, part)).toThrow();
  expect(() => page.load(cursor)).toThrow();
  expect(page.load(ordinary)).toBe(40);
  now = TIMEOUTS.cursorMs;
  expect(() => page.load(ordinary)).toThrow();
});

it("uses calendar days, preserves false filters and omits missing IMAP keys", () => {
  const bounds = searchBounds({}, Date.parse("2024-03-01T23:59:59Z"));
  expect(bounds).toEqual({ since: "2024-02-01", before: "2024-03-02" });
  expect(searchQuery({ from: "  ☃ ", unseen: false, flagged: false }, bounds, "1:500"))
    .toEqual({ uid: "1:500", ...bounds, from: "☃", seen: true, flagged: false });
  expect(searchQuery({ unseen: true, flagged: true }, { since: null, before: null }, "33:77"))
    .toEqual({ uid: "33:77", seen: false, flagged: true });
  expect(searchQuery({}, { since: null, before: null }, "3:4")).toEqual({ uid: "3:4" });
  expect(() => searchBounds({ since: "2026-05-02", before: "2026-05-02" })).toThrow();
  expect(() => searchQuery({ body: "a\r\nb" }, bounds, "1:2")).toThrow();
});

it("rejects raw controls, malformed dates, wrong kinds, non-booleans and unknown inputs", () => {
  const schema = readTools.find(tool => tool.name === "search_messages")!.inputSchema;
  for (const invalid of [
    { folder: mintHandle("draft") }, { since: "2024-02-30" }, { before: "2024-03-02", since: "2024-04-10" },
    { unseen: "true" }, { from: "\nabc" }, { subject: "\ud800" }, { to: " " }, { body: "🐈".repeat(257) },
    { raw: "SEARCH ALL" }, { limit: 51 }, { snippet_chars: -1 },
  ]) expect(schema.safeParse(invalid).success).toBe(false);
  expect(schema.parse({ from: "  abc ", subject: "🐈".repeat(256) })).toMatchObject({
    from: "abc", limit: 10, folder: "inbox", snippet_chars: 120,
  });
});

it("keeps error details private and distinguishes server refusals, transport loss and overflow", () => {
  for (const [error, code] of [
    [{ authenticationFailed: true, responseStatus: "NO" }, "AUTH_FAILED"],
    [{ authenticationFailed: true, serverResponseCode: "UNAVAILABLE" }, "UNAVAILABLE"],
    [{ code: "SELF_SIGNED_CERT_IN_CHAIN" }, "TLS_ERROR"],
    [{ code: "InvalidSearchResponse" }, "SEARCH_UNSUPPORTED"],
    [{ serverResponseCode: "OVERQUOTA" }, "QUOTA_EXCEEDED"],
    [{ code: "LiteralTooLarge" }, "LIMIT_EXCEEDED"],
    [{ code: "ETHROTTLE", throttleReset: 1100 }, "RATE_LIMITED"],
  ] as const) {
    const failure = imapError({ ...error, responseText: "user@icloud.example" });
    expect(failure.code).toBe(code);
    expect(JSON.stringify(failure)).not.toContain("user@icloud.example");
  }
});

it("reserves the continuation in the byte budget and refuses an indivisible result", () => {
  const half = "🐈".repeat(LIMITS.resultBytes / 8);
  expect(fitsPage([], half)).toBe(true);
  expect(fitsPage([half], half)).toBe(false);
  expect(() => fitsPage([], half + half)).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
});
