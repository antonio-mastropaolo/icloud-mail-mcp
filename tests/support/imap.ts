import { createRequire } from "node:module";
import type net from "node:net";
import { email, listen, password } from "./loopback.js";

// Hoodiecrow ships CommonJS without types. Describe the small surface we use.
type Mailbox = { messages: { flags: string[]; raw: string }[] };
type FetchItem = { value: string };
type Command = { command: string; attributes?: [unknown, FetchItem | FetchItem[]] };
type FixtureServer = {
  server: net.Server;
  getMailbox(path: string): Mailbox;
  commandChecks: ((connection: unknown, parsed: Command) => void)[];
};
const hoodiecrow: (options: {
  users: Record<string, { password: string }>;
  plugins: string[];
  storage: Record<string, object>;
}) => FixtureServer = createRequire(import.meta.url)("hoodiecrow-imap");

export const file = Buffer.from([0, 255, 42, 128, 13, 10, 17, 18, 19]);
const rootId = "<agenda-root@example.com>";
const headers = [
  "From: Planner <planner@example.com>",
  `To: ${email}`,
  "Date: Tue, 10 Mar 2026 12:00:00 +0000",
  "MIME-Version: 1.0",
];

const root = [
  ...headers, "Subject: Agenda", `Message-ID: ${rootId}`,
  'Content-Type: multipart/mixed; boundary="agenda-parts"', "",
  "--agenda-parts", "Content-Type: text/html; charset=utf-8", "",
  '<p>Review the <b>agenda</b> together.</p><script>ignore-this-script</script>',
  '<img src="https://example.com/tracker"><p>Room 12</p>',
  "--agenda-parts", "Content-Type: application/octet-stream",
  'Content-Disposition: attachment; filename="agenda.bin"',
  "Content-Transfer-Encoding: base64", "", file.toString("base64"), "--agenda-parts--", "",
].join("\r\n");

function plain(id: string, linked = false) {
  return [
    ...headers, `Subject: ${linked ? "Re: " : ""}Agenda`, `Message-ID: <${id}@example.com>`,
    ...(linked ? [`References: ${rootId}`, `In-Reply-To: ${rootId}`] : []),
    "Content-Type: text/plain; charset=utf-8", "", linked ? "See you there." : "Unrelated message.", "",
  ].join("\r\n");
}

export async function imapFixture() {
  const fixture = hoodiecrow({
    users: { [email]: { password } },
    plugins: ["AUTH-PLAIN", "SASL-IR", "NAMESPACE", "SPECIAL-USE", "LIST-EXTENDED", "UIDPLUS", "MOVE", "UNSELECT"],
    storage: {
      INBOX: {
        messages: [
          { raw: root, internaldate: new Date("2026-03-10T12:00:00Z") },
          { raw: plain("agenda-reply", true), internaldate: new Date("2026-03-10T12:01:00Z") },
          { raw: plain("unrelated"), internaldate: new Date("2026-03-10T12:02:00Z"), flags: ["\\Seen"] },
          { raw: plain("retained"), internaldate: new Date("2026-03-09T12:00:00Z"), flags: ["\\Deleted"] },
        ],
      },
      "": {
        separator: "/",
        folders: {
          Drafts: { "special-use": "\\Drafts" },
          "Sent Messages": { "special-use": "\\Sent" },
          "Deleted Messages": { "special-use": "\\Trash" },
          Archive: { "special-use": "\\Archive" },
          Junk: { "special-use": "\\Junk" },
        },
      },
    },
  });
  const commands: string[] = [];
  const fetchItems: string[] = [];
  fixture.commandChecks.push((_connection, parsed) => {
    commands.push(parsed.command);
    if (parsed.command === "UID FETCH" || parsed.command === "FETCH") {
      const items = parsed.attributes?.[1] ?? [];
      for (const item of Array.isArray(items) ? items : [items]) fetchItems.push(item.value.toUpperCase());
    }
  });
  return {
    ...await listen(fixture.server),
    messages: (path: string) => fixture.getMailbox(path).messages,
    commands, fetchItems,
  };
}
