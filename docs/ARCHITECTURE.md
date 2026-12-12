# Phase 2 architecture

One Node ESM process serves one account and one stdio session. The scaffold supports discovery and safe errors. The four tool arrays start empty. Replace the temporary registrations and adapter factories during implementation.

## File ownership

| Owner | Exclusive paths |
| --- | --- |
| A, MCP and integration | `src/index.ts`, `src/server.ts`, `src/mcp/**`, `src/logger.ts` |
| B, IMAP and reading | `src/imap/**`, `src/mail/**`, `src/tools/read.ts`, `src/tools/organize.ts` |
| C, drafts and submission | `src/smtp/**`, `src/drafts/**`, `src/tools/drafts.ts`, `src/tools/send.ts` |
| D, distribution and tests | `.cursor-plugin/**`, `mcp.json`, `skills/**`, `assets/**`, `README.md`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `.github/**`, `tests/**`, `vitest.config.ts`, `eslint.config.js` |
| Shared and frozen | `src/types.ts`, `src/errors.ts`, `src/config.ts`, `src/contracts.ts`, `package.json`, `tsconfig.json`, `scripts/bundle.mjs` |

Keep the frozen contracts unchanged during parallel implementation. Generate the executable `dist/index.js` with `npm run build` after integration. The checked-in bundle must be self-contained.

## Wiring and tool results

- A captures `loadConfig()` once. Pass the full `MailConfig` only to `createImapMailStore(config, logger)` and `createSmtpSubmitter(config, logger)`. Pass `publicConfig(config)` to `createLedger` and the request context. Factories must be lazy so discovery works without credentials, storage or sockets.
- A calls `config.requireAccount()` before tool execution. Adapters call `requireCredentials()` before connecting. The process loader removes the credential entries after capture. Keep the password out of handlers, diagnostics, protocol frames and storage.
- Register `readTools`, `organizeTools`, `draftTools` and `sendTools` by name in `TOOL_NAMES` order. Check for missing, duplicate and extra names. Use `TOOL_ANNOTATIONS[name]` for all four hints.
- B and C use `defineTool` for schema inference and strict Zod objects for inputs and outputs. Handlers return the success data object and throw `IcloudMailError` on failure. A wraps the data schema for registration and enforces exactly one branch of `{ok:true,data}` or `{ok:false,error}`.
- Validate errors against `errorSchema` too. Use `toToolError(error, annotations.readOnlyHint)`. Only a transient, side-effect-free read can opt into `retryable`. The temporary `NOT_IMPLEMENTED` code maps to `CAPABILITY_UNAVAILABLE` on the wire.
- Return matching compact JSON text and structured content, each at most 64 KiB. Reserve stdout for MCP. The logger accepts only `LogEvent` fields, redacts defensively and writes to stderr.
- Use `ctx.now()` and `deadlineMs` in Unix milliseconds. Forward the signal and deadline to adapters. Cancel work on shutdown, consume pending approvals and close adapters without releasing unresolved claims.

## IMAP and draft handoff

B owns the session tables. Use `mintHandle(kind)` and `handleSchema(kind)` for public references. Validate membership, account, expiry, current selection and UIDVALIDITY separately. A cursor names retained query state and the first omitted item. Body cursors also bind the renderer, page size and revision.

`encodeMessageId` encodes the exact folder path, decimal UIDVALIDITY and decimal UID as a canonical base64url JSON tuple. This reversible identity stays inside the adapters. Keep handles stable per tuple within a session and hash the tuple with the account identity for durable keys. Never substitute a sequence number or Internet Message-ID.

| Operation | Contract between B and C |
| --- | --- |
| Read | B uses PEEK, preserves flags and returns bounded pages. `fetchSource` and `readAttachment` provide complete normalized data for composition or fail on overflow. |
| Identify | `resolveDraft` returns a session reference without mailbox I/O. C checks the ledger before requiring live membership. Use `untracked_revision` only for an untracked copy. |
| Inspect | B returns `{ref,message}` from the live Drafts folder. C joins revision and submission status and exposes only the public projection. `findDraft` additionally returns complete canonical content for revalidation. |
| Save | C composes private MIME including Bcc and passes the expected fields and revision. B APPENDs once with `\Draft` and `\Seen`, verifies the exact read-back and supplies the first page. C records the verified revision and semantic digest before making it eligible. |
| Edit | C claims the current revision, rechecks the original after saving and activates the replacement atomically. Keep both copies and invalidate stale previews. |
| Dispose | B prepares the exact move plan and releases the mailbox lock. The handler obtains a fresh Trash approval. C also claims the revision for draft disposal. B revalidates under lock and verifies native UID MOVE. Never expunge or fall back to COPY and deletion. |

## Approval, SMTP and persistence

Only literal `ICLOUD_ALLOW_SEND=true` enables SMTP. The status tool may use the AUTH-only probe after opt-in. Only `send_draft` may call `submit`. A successful probe is a prerequisite for preview.

A supplies a request-bound `ApprovalGateway`. Require a correlated form response accepting exactly one true boolean, `approve_move` or `approve_send`. Fail closed without a trusted form. Never clip the review. A form expires after two minutes or the earlier request or preview deadline.

C binds a single in-memory preview to the session, revision, recipient envelope and frozen bytes for five minutes. Consume the token once, check the full subject, obtain approval and re-read the draft before reserving. Keep Bcc in the envelope and remove Bcc headers from the wire and Sent copy.

C uses a private account-scoped SQLite ledger. Persist only pseudonymous keys, revisions, generated Message-IDs, digests, counts, times, claims and outcomes. Exclude message data, addresses, secrets and tokens. Keep transactions short and hold no locks over approvals or network calls.

Reserve before SMTP. A lost final response blocks replay. Record full or partial acceptance before checking Sent. Return stored acceptance on repeat calls. Only full acceptance, a conclusive negative lookup and a winning filing claim permit one Sent APPEND. A filing failure cannot trigger submission. Keep the original draft.

## Configuration and offline checks

The private settings are `ICLOUD_EMAIL`, `ICLOUD_APP_PASSWORD` and optional `ICLOUD_ALLOW_SEND`. The optional absolute `ICLOUD_STATE_DIR` overrides the per-user state directory. The default uses the OS state location under `icloud-mail-mcp`. The ledger implementation checks ownership, permissions and storage safety before writes.

Production uses implicit TLS at `imap.mail.me.com:993` and mandatory STARTTLS at `smtp.mail.me.com:587`. Both verify the peer and require TLS 1.2 or newer.

**Test only.** Use `ICLOUD_IMAP_HOST`, `ICLOUD_IMAP_PORT`, `ICLOUD_IMAP_SECURE`, `ICLOUD_SMTP_HOST` and `ICLOUD_SMTP_PORT` with synthetic credentials and isolated fixtures. Changing a port or IMAP security requires an explicit loopback host (`127.0.0.1`, `::1` or `localhost`). SMTP still requires STARTTLS. Keep these variables out of plugin settings.

Run `npm run typecheck`, `npm run lint`, `npm run build` and `npm test`. Vitest skips live suites, disables environment-file loading and clears inherited mail settings. Use synthetic addresses such as `user@icloud.example`. Never contact a real mail service in these checks.
