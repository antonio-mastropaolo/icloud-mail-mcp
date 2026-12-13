import { expect, it } from "vitest";
import { LIMITS } from "../../../src/config.js";
import { fitsResult, Handles } from "../../../src/imap/ids.js";
import { parseHeaders, parseMime } from "../../../src/mail/mime.js";
import { safeFilename } from "../../../src/mail/content.js";
import { decodeFile, inspectParts } from "../../../src/mail/parts.js";
import { clip, paginateBody, project, visible } from "../../../src/mail/text.js";
import { conversation, internetIds, type ThreadNode } from "../../../src/mail/threads.js";
import { mintHandle } from "../../../src/types.js";

it("converts HTML offline, removing hidden or active content and retaining visible link labels", () => {
  const result = project(undefined, [
    '<script>bad</script><style>bad</style><form>bad</form><div hidden>bad</div>',
    '<p style="display: none">bad</p><i aria-hidden="true">bad</i><svg><text>bad</text></svg>',
    '<img src="https://example.com/pixel" alt="bad"><a href="https://example.com">label</a>',
    '<ul><li>cat</li><li>dog</li></ul>',
  ].join(""));
  expect(result.source).toBe("html");
  expect(result.text).toContain("label");
  expect(result.text).toContain("cat");
  expect(result.text).not.toMatch(/bad|https|pixel/i);
  expect(project("Plain\r\nbody", "<p>HTML</p>")).toEqual({ source: "plain", text: "Plain\nbody" });
  expect(visible("a\u202eb\0c")).toBe("a\\u202eb\\u0000c");
  expect(clip("🐈ab", 2)).toBe("🐈a");
  expect(() => project("x".repeat(LIMITS.textBytes + 1))).toThrow();
});

it("counts Unicode scalars and preserves the first omitted character across byte and page limits", () => {
  const handles = new Handles();
  const binding = ["message", mintHandle("message")];
  const body = project("🐈x🐈y🐈z");
  const first = paginateBody(handles, binding, body, { max_chars: 3 }, {});
  expect(first).toMatchObject({ text: "🐈x🐈", offset_chars: 0, truncated: true });
  const body_cursor = first.next_body_cursor!;
  const rest = paginateBody(handles, binding, body, { max_chars: 3, body_cursor }, {});
  expect(rest).toMatchObject({ text: "y🐈z", offset_chars: 3, truncated: false, next_body_cursor: null });
  expect(() => paginateBody(handles, binding, body, { max_chars: 4, body_cursor }, {})).toThrow();
  expect(() => paginateBody(handles, binding, project("changed"), { max_chars: 3, body_cursor }, {})).toThrow();
  const fields = { other: "x".repeat(5000) };
  const long = project("🌱".repeat(16000));
  const page = paginateBody(handles, binding, long, { max_chars: 16000 }, fields);
  expect(fitsResult({ ...fields, body: page })).toBe(true);
  expect(page.truncated).toBe(true);
  const last = paginateBody(handles, binding, long, { max_chars: 16000, body_cursor: page.next_body_cursor! }, fields);
  expect(page.text + last.text).toBe(long.text);
});

it("decodes RFC 2047, Latin-1 and quoted printable with bounded attachment streams", async () => {
  const headers = [
    "From: User <user@icloud.example>", "Subject: =?utf-8?B?4piD?=", "To: reader@example.com",
    "References: <a@example.com>\r\n <b@example.com>", "Content-Type: multipart/mixed; boundary=parts", "", "",
  ].join("\r\n");
  const decoded = await parseHeaders(Buffer.from(headers));
  expect(decoded.subject).toBe("☃");
  expect(decoded.references).toEqual(["<a@example.com>", "<b@example.com>"]);
  expect(decoded.headers_incomplete).toBe(false);
  const body = [
    "--parts", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "", "caf=E9",
    "--parts", "Content-Type: application/octet-stream", "Content-Disposition: attachment; filename=file.bin",
    "Content-Transfer-Encoding: base64", "", "AP8=", "--parts--", "",
  ].join("\r\n");
  const message = Buffer.from(headers + body);
  expect(await parseMime(message, true)).toMatchObject({
    projection: { text: "café", source: "plain" }, files: [{ section: "2", filename: "file.bin", bytes: Buffer.from([0, 255]) }],
  });
  expect((await parseMime(message)).files).toHaveLength(0);
  expect((await parseHeaders(Buffer.from("Subject: one\r\nSubject: two\r\n\r\n"))).headers_incomplete).toBe(true);
  await expect(parseHeaders(Buffer.alloc(LIMITS.headerBytes + 5))).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
});

it("rejects hostile names, oversized decoded files, malformed lengths and deep nesting", async () => {
  for (const name of ["..", "a/b", "a\\b", "https://example.com", "\u202egnp", "file\0"]) expect(safeFilename(name)).toBe(false);
  const structure = inspectParts({ type: "multipart/mixed", childNodes: [
    { type: "text/plain" }, { type: "image/png", disposition: "inline", parameters: { name: "photo.png" } },
    { type: "application/octet-stream", parameters: { name: "file.bin" }, encoding: "base64" },
  ] });
  expect(structure.hasAttachment).toBe(true);
  expect(structure.files.map(file => file.section)).toEqual(["2", "3"]);
  const file = structure.files[1]!;
  await expect(decodeFile(file, Buffer.from("AP8="))).resolves.toEqual(Buffer.from([0, 255]));
  await expect(decodeFile({ ...file, size: 5 }, Buffer.from("AP8="))).rejects.toMatchObject({ code: "MIME_UNSUPPORTED" });
  await expect(decodeFile(file, Buffer.from(Buffer.alloc(LIMITS.attachmentBytes + 1).toString("base64"))))
    .rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  const nested = (depth: number): Parameters<typeof inspectParts>[0] =>
    depth ? { type: "multipart/mixed", childNodes: [nested(depth - 1)] } : { type: "text/plain" };
  expect(() => inspectParts(nested(LIMITS.mimeDepth))).toThrow();
});

it("links exact header IDs only, excludes duplicate targets and breaks reference cycles", () => {
  const node = (uid: number, id: string, references: string[]): ThreadNode => ({
    id: mintHandle("message"), path: "INBOX", uid, date: "2026-02-10T00:00:00.000Z",
    internet_message_id: id, references, in_reply_to: null,
  });
  const ids = internetIds("<a@example.com> <bad> <b@example.com> <c@example.com> <d@example.com>");
  const [a, b, c, d] = ids as [string, string, string, string];
  const root = node(1, a, [b]);
  const reply = node(2, b, [a, c]);
  const followup = { ...node(3, d, []), in_reply_to: b };
  const result = conversation([reply, node(4, c, []), node(5, c, []), followup, root], root.id);
  expect(result.ids).toEqual([root.id, reply.id, followup.id]);
  expect(result.reasons).toContain("ambiguous_message_id");
});
