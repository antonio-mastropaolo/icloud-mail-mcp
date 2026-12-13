# Architecture

Each Node ESM process serves one account and one MCP stdio session. The plugin
uses automatic discovery for the `mail` server in `mcp.json` and the `icloud-mail`
skill. The executable is the self-contained `dist/index.js` bundle.

## Request path

1. `src/index.ts` starts `src/server.ts`, which captures configuration once and
   connects the MCP server to `MailStdioTransport`. Only JSON-RPC goes to stdout.
   The logger emits allowlisted diagnostic fields on stderr.
2. `src/mcp/server.ts` combines four tool arrays. The registry checks the exact
   20 names from `src/contracts.ts`, applies all four annotations and registers
   strict Zod input and output schemas. Discovery needs no credentials, ledger
   or network.
3. `src/mcp/session.ts` checks the account, assigns a deadline and cancellation
   signal and creates a request-bound approval gateway. It lazily creates the
   IMAP store, SMTP submitter and ledger. Only the mail adapters can access
   the app password. The loader removes credential variables after capture.
4. Handlers return data or throw a catalogued error. `src/mcp/results.ts`
   validates the success or error branch, emits matching structured content and
   compact JSON text and enforces a 64 KiB limit per representation. Only
   transient reads can be retryable.
5. EOF or shutdown cancels requests and closes adapters. The ledger stays open
   while active handlers record final outcomes. Unresolved claims remain blocked.

## IMAP and drafts

`src/imap/session.ts` queues operations on a single connection. Reads select
with EXAMINE and use UID BODY.PEEK. Writable selections end by disconnecting
to avoid an expunging CLOSE. Special roles must be unambiguous and verified.
Moves require native UID MOVE and verified source absence and destination
identity. There is no COPY and delete fallback or arbitrary flag setter.

The session handle table maps opaque IDs to exact folder, UIDVALIDITY and UID
tuples. It binds part references and cursors to the original item or query.
Only hashed account and tuple keys go into the ledger. A change of mailbox
generation invalidates live references. An offline receipt lookup can still
identify a previously accepted draft.

`src/mail/` handles bounded MIME parsing and text rendering. Its canonical
content hash covers the sender, ordered recipient groups, subject, normalized
body, fixed Date, Message-ID, reply linkage and decoded attachment metadata and
bytes. IMAP read-back and the ledger use this same definition.

Draft tools APPEND once with the Draft and Seen flags, verify the saved copy
and track its revision. An edit claims the current revision and activates its
verified replacement while retaining the superseded copy. A lost acknowledgment
allows only read-only reconciliation. Untracked drafts remain readable.

## Approval and submission

`src/approval.ts` prepares escaped reviews. `src/mcp/approval.ts` requires an
accepted, correlated form with exactly one true boolean, `approve_move` for
Trash or `approve_send` for submission. The time limit is two minutes or the
earlier request or preview deadline. The server releases mailbox locks before
asking for approval and rechecks the exact target afterward.

Only literal `ICLOUD_ALLOW_SEND=true` enables SMTP. `account_status` has an
AUTH-only probe. Only `send_draft` can submit. A successful probe, eligible
sender, verified Drafts and Sent roles, a usable ledger and form support are
required for preview. The one active in-memory preview binds a token digest to
the account, session, draft revision, content hash, persistent flags, envelope
and frozen Bcc-free bytes. Confirmation consumes the token, checks the exact
subject and revalidates the draft before and after approval within five minutes.

`src/drafts/storage.ts` loads Node's built-in SQLite lazily and checks private
storage permissions. Without a usable ledger, new drafts can be saved with
unknown submission status. Updates, draft disposal and submission are blocked.
Short transactions serialize claims. No transaction spans network I/O.

A committed reservation precedes the one SMTP submission. A lost final response
blocks replay. Full or partial acceptance is recorded before observing Sent.
Only full acceptance, a conclusive negative lookup and a winning filing claim
permit one Sent APPEND. Failure to record a receipt skips filing. A filing
failure cannot initiate another SMTP submission. Repeated accepted revisions
return the recorded receipt.

## Transport and verification

Production uses implicit TLS on `imap.mail.me.com:993` and required STARTTLS
on `smtp.mail.me.com:587`. Both verify certificates and require TLS 1.2 or newer.
Only tests use `ICLOUD_IMAP_HOST`, `ICLOUD_IMAP_PORT`, `ICLOUD_IMAP_SECURE`,
`ICLOUD_SMTP_HOST` and `ICLOUD_SMTP_PORT`. Port changes and cleartext IMAP
require an explicit loopback host. `localhost` dials `127.0.0.1`. SMTP still
requires STARTTLS and a verified peer.

Run `npm run check` for typechecking, lint, a fresh build and all offline tests.
The default mocks use in-memory streams. `ICM_TEST_TCP=1 npm run test:integration`
requires IPv4 loopback listeners and exercises both clients on random ports.
The stdio contract copies the bundle alone into a temporary directory and
restricts filesystem reads to that directory.
