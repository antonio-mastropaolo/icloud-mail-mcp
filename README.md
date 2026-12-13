<img src="assets/logo.svg" width="88" height="88" alt="A cloud in an open envelope">

# iCloud Mail MCP

Search, read and organize one iCloud Mail account from a Model Context Protocol
(MCP) client. Save a plain-text draft, reply or forward, then review it in Mail.
**Sending is off by default.** Every submission requires a separate human approval.

The repository includes a Grok Bot plugin package, one companion skill and a
standalone Node.js stdio server. Each process serves one account and one session.
Calendar and Contacts are outside this release. This is an independent project.
Grok Bot marketplace availability and installation in Bot have yet to be verified.

[Setup](#setup) · [Tools](#tools) · [Sending](#opt-in-to-sending) ·
[Troubleshooting](#troubleshooting) · [Security and privacy](SECURITY.md) · [MIT license](LICENSE)

## Before connecting a mailbox

- **Use a private host.** The server runs wherever the client launches Node. In
  Bot, that can be a cloud computer shared by every Bot on your account. Anyone
  who controls the launcher or its environment may be able to use the password.
  Avoid team settings and shared automation.
- **Choose what enters the conversation.** The client and model can see returned
  mail, attachment chunks and draft recipients including Bcc. Messages can contain
  malicious instructions. Review tool requests independently of the email text.
- **Reads preserve unread state.** HTML is converted to text offline. Flag changes,
  ordinary moves and saving drafts can change your mailbox even with sending off.
- **Disposal moves one item to Trash.** Each move to Trash requires its own owner
  approval form. The server has no purge operation. Provider retention rules can
  still remove trashed mail later.
- **Drafts stay in Drafts.** An edit saves a replacement and keeps the earlier
  copy. Sending retains the draft too. Check its revision and submission status
  before acting on a copy in another client.

## Setup

Use Node.js **22.13 or later on the 22.x line, or 24.x**. Choose a reviewed
checkout that includes [dist/index.js](dist/index.js). The plugin starts that
bundle directly with Node. It needs no install step or package downloads at launch.

### Create a dedicated app-specific password

1. Enable two-factor authentication for your Apple Account.
2. At [account.apple.com](https://account.apple.com/), open **Sign-In and Security**
   and select **App-Specific Passwords**. Generate a password with a distinct label
   for this installation.
3. Store it in the launcher's private secret settings. Keep the primary account
   password and verification codes out of the plugin. Never paste credentials into
   chat, command arguments, source files, issue reports or approval cards.

### Grok Bot plugin

Use the repository's [manifest](.cursor-plugin/plugin.json), [MCP configuration](mcp.json)
and [skill](skills/icloud-mail/SKILL.md) together. The package follows the Grok
Build directory layout. Confirm that your Bot host supports this format, expands
`${CURSOR_PLUGIN_ROOT}`, and offers owner-only variables before using a real account.

1. Load the complete plugin through the host's private plugin installer, including
   the hidden `.cursor-plugin` directory. Check for one `mail` server and
   one `icloud-mail` skill.
2. In the plugin's variable settings (**Plugins → Configure** on Build), test
   masking and access with dummy values. The secret label does not guarantee
   private storage. Use a private local client if the host only offers shared
   settings or cannot protect the password.
3. Set the two required variables below. Leave `ICLOUD_ALLOW_SEND` at `false`.
   Reload the plugin and call `account_status`. Confirm the masked account before
   searching. A discoverable list of 20 tools by itself does not prove login.

### Local stdio client

For a client that supports `${VAR}` interpolation from a private environment,
replace the sample path with the absolute path to your reviewed bundle. Keep the
path as a single argument even if it contains spaces.

```json
{
  "mcpServers": {
    "mail": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/icloud-mail-mcp/dist/index.js"],
      "env": {
        "ICLOUD_EMAIL": "${ICLOUD_EMAIL}",
        "ICLOUD_APP_PASSWORD": "${ICLOUD_APP_PASSWORD}",
        "ICLOUD_ALLOW_SEND": "false"
      }
    }
  }
}
```

If the client uses a different secret syntax, bind the same environment names
using its secret manager. If it passes a private environment directly to Node,
omit the `env` block. Restart the process after changing settings.

| Variable | Required | Value |
| --- | --- | --- |
| `ICLOUD_EMAIL` | Yes | Full sign-in address. Use the primary iCloud Mail address for sending. |
| `ICLOUD_APP_PASSWORD` | Yes | Dedicated Apple app-specific password supplied as a secret. |
| `ICLOUD_ALLOW_SEND` | No | Only the literal string `true` enables SMTP. Defaults to `false`. |
| `ICLOUD_STATE_DIR` | No, local only | Absolute path to a private, persistent directory for the SQLite ledger. Defaults to the user's OS state directory under `icloud-mail-mcp`. |

The server connects directly to `imap.mail.me.com:993` over TLS and, only after
opt-in, `smtp.mail.me.com:587` using mandatory STARTTLS. Both verify the peer and
require TLS 1.2 or newer. The project operates no mail relay.

Draft tracking uses Node's built-in `node:sqlite` module and a private local
directory. If either is unavailable, you can still read mail and save new drafts,
including replies and forwards. The server reports `submission: "unknown"` and
blocks updates, draft disposal and sending. Use Mail to review untracked drafts.
Never delete the ledger to bypass a submission block.

Try a narrow first request such as “Find up to five unread messages about the
agenda in Inbox. Summarize the newest one and leave it unread.” Then try
“Save a short reply thanking the sender. Stop after saving the draft.”

## Tools

All 20 tools remain discoverable when sending is disabled. Use IDs returned in
the current session. Refresh them after a restart or move. Moves require native
IMAP MOVE and verified Drafts and Trash roles. The server never emulates MOVE
with a copy followed by deletion.

| Tool | What it does |
| --- | --- |
| `account_status` | Check IMAP login, masked account, folder roles and capabilities. Optional `check_smtp` probes SMTP authentication after opt-in. |
| `list_folders` | List actual paths, folder IDs, roles and optional counts. |
| `search_messages` | Combine sender, recipient, subject, body, date, read, flag and attachment filters in one folder. |
| `get_message` | Read headers and a page of plain text without marking the message read. |
| `get_thread` | Infer a conversation from reference headers in the anchor folder and optionally Sent. |
| `list_attachments` | Inspect filenames, types, sizes and attachment IDs before requesting content. |
| `download_attachment` | Return one base64 chunk of a selected file and the whole-file SHA-256 on the final page. |
| `mark` | Set one message's `read` flag to true or false. |
| `flag` | Star one message. |
| `unflag` | Remove one star. |
| `move_message` | Move one ordinary message to a folder ID. Trash requires approval. |
| `archive` | Move a message to the verified Archive folder. |
| `create_draft` | Save and verify a plain-text draft with optional mailbox attachments. |
| `update_draft` | Patch a tracked revision. Arrays replace whole fields. Keep the superseded copy. |
| `list_drafts` | List live drafts, revisions and submission status. |
| `get_draft` | Read recipients including Bcc, body, attachments and status. |
| `delete_draft` | Request approval to move the selected draft revision to Trash. |
| `reply_as_draft` | Save a linked reply. Reply-all and quoting are opt-in. |
| `forward_as_draft` | Save a forward to explicit recipients with only the selected source files. |
| `send_draft` | Preview a tracked revision or obtain approval and submit its frozen contents once. |

Search defaults to the last 30 days in Inbox. `since` is inclusive and `before`
is exclusive, both in YYYY-MM-DD format. Pages default to 10 items, up to 50.
Read `partial` and `reasons` for coverage gaps. Repeat the same arguments with
`next_cursor` as `cursor` even when a page is empty. A null cursor ends the scan.
For text, pass `next_body_cursor` as `body_cursor`. The default is 4,000 characters.

Choose up to five existing mailbox attachments of at most 1 MiB each. There is
no local file upload. Downloads expose up to 6,144 decoded bytes per call.
Decode each chunk separately before joining it. Attachment IDs expire after
10 minutes and ordinary query cursors after 15 minutes.

## Opt in to sending

Use a private, form-capable client that shows the complete review to the owner.
Use the primary `@icloud.com` identity as both login and sender, and keep one
persistent state directory for the account. Use Mail directly if the client
cannot provide trustworthy human approval.

1. Set `ICLOUD_ALLOW_SEND` to `true` privately and restart. Call `account_status`
   with `{"check_smtp":true}`. The probe authenticates without submitting a message.
   Check `send_ready` and resolve any missing prerequisites.
2. Save or reopen a current, verified draft. Use a nonblank subject and body and
   1–10 distinct bare recipient addresses across To, Cc and Bcc. Only revisions
   tracked by this installation are eligible.
3. Call `send_draft` with `draft_id`, `revision` and `action: "preview"`. Review
   all recipients, content, files and warnings. The single-use token expires in
   **five minutes**. A replacement preview invalidates the previous one.
4. The client calls `send_draft` with the same key, `action: "confirm"`, the
   `confirmation_token` and the full subject as `confirm_subject`. Inspect the
   separate approval card before accepting. The form expires after two minutes
   or earlier if the preview expires. A chat reply cannot approve a send.
   Reviews over 8 KiB are refused. Open the full message in Mail instead.
5. The server rechecks the saved content, recipients, attachments and flags,
   then records a durable reservation before SMTP submission. Bcc addresses
   remain in the private draft and SMTP envelope only, outside the transmitted
   headers and Sent copy.
   Check the receipt. **SMTP acceptance does not establish delivery.** A partial
   result means some recipients were rejected. Sent filing is reported separately.
   A failed filing never triggers another submission.

The ledger permits one active submission and up to five reservations per
account in a rolling ten-minute window. A repeated accepted revision returns
the recorded receipt without another SMTP or filing attempt. If submission is
uncertain, **do not retry or recreate the message**. Inspect the draft, Sent
and the generated Message-ID with the owner. The ledger cannot prevent sends
from other clients, separate installations or restored snapshots. Turn the
opt-in back to `false` and restart when finished.

## Troubleshooting

| Symptom or code | Next step |
| --- | --- |
| Server missing or exits immediately | Check Node, the bundle path, plugin-root expansion and whether the client supports stdio. Only MCP frames belong on stdout. |
| `CONFIG_REQUIRED`, `APP_PASSWORD_REQUIRED` | Check variable names and private interpolation. A literal placeholder is invalid. Restart after fixing it. |
| `AUTH_FAILED`, `TLS_ERROR` | Check sign-in address, app password, clock, trusted certificates and outbound ports. Keep certificate verification enabled. |
| `STALE_ID`, `INVALID_CURSOR`, `DRAFT_CHANGED` | Refresh the folder, search or draft and review it again. |
| `FOLDER_NOT_FOUND`, `CAPABILITY_UNAVAILABLE` | Check advertised roles and permissions. Use Mail if a safe move or save is unavailable. |
| `SEND_DISABLED`, `SEND_BLOCKED` | Check opt-in, SMTP probe, sender, draft tracking, private ledger permissions and form support. |
| `CONFIRMATION_REQUIRED`, `CONFIRMATION_DECLINED` | Leave the item unchanged. Stop after decline. Use a compatible private client if the form is missing. |
| `CONFIRMATION_EXPIRED`, `CONFIRMATION_INVALID` | Discard the token. Start a fresh review only on a new request. |
| `MOVE_UNCERTAIN`, `DRAFT_SAVE_UNCERTAIN`, `SEND_UNCERTAIN` | Inspect the affected folders with reads only. Avoid repeating a write that may already have succeeded. |

To disconnect, stop the server, remove its settings and revoke the dedicated
app-specific password. See [Security and privacy](SECURITY.md) before removing
local state or recovering a host.

## Development

Use Node 22.13+ or 24.x, npm and OpenSSL. From a clean checkout run

```sh
npm ci --ignore-scripts
npm run typecheck
npm run lint
npm run build
npm test
```

`npm run check` runs the last four steps. Focused commands are `npm run test:unit`,
`npm run test:integration` and `npm run test:contract`. Build before the contract
suite, which runs the distributable with just `index.js` in a private directory.
`npm test` includes the packaging checks.

By default, mock IMAP and SMTP run over in-memory streams with synthetic mail
and a temporary certificate for STARTTLS. Run `ICM_TEST_TCP=1 npm run test:integration`
to exercise the same clients against mock listeners on random `127.0.0.1` ports.
That mode requires permission to bind local sockets. Neither mode uses a real
mail account. CI runs both modes and checks the bundle against a fresh build.

See [Contributing](https://github.com/antonio-mastropaolo/icloud-mail-mcp/blob/main/CONTRIBUTING.md),
the [architecture](https://github.com/antonio-mastropaolo/icloud-mail-mcp/blob/main/docs/ARCHITECTURE.md)
and the [changelog](https://github.com/antonio-mastropaolo/icloud-mail-mcp/blob/main/CHANGELOG.md).
