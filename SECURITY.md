# Security and privacy

## Report a vulnerability privately

Use [GitHub private vulnerability reporting](https://github.com/antonio-mastropaolo/icloud-mail-mcp/security/advisories/new)
if available. If the form is unavailable, ask the maintainer to enable private
reporting without disclosing the issue in public. Report the affected version,
client, operating system, expected behavior, impact and minimal synthetic steps.
Use an example address such as `user@icloud.example`. Omit all credentials,
mail, tokens, protocol traces, screenshots of real accounts and database files.

The latest 0.1.x release is the maintenance target. Upgrade to a reviewed fix
when available. If you suspect credential exposure, disconnect and revoke the
dedicated app-specific password immediately.

## Where data goes

- One stdio process handles one account. The host supplies the full email and
  an app-specific password in the launch environment. The server removes these
  entries from its own environment after capture. Copies may remain in launcher
  settings, parent processes, memory and host backups.
- IMAP uses `imap.mail.me.com:993` over TLS. Opted-in SMTP uses
  `smtp.mail.me.com:587` with mandatory STARTTLS before authentication. Both
  verify certificates and hostnames. Loopback overrides are for synthetic tests.
- The client, model and conversation history can receive search results, email
  text, selected file bytes, Bcc addresses, review details and tokens. Check the
  host's own retention, logging and recovery settings. Keep raw debugging off.
  The server reserves stdout for MCP and limits diagnostics on stderr.
- A Bot account can share a computer and command credentials across Bots. A
  malicious launcher, dependency, administrator or neighboring automation with
  the same access could use the underlying credential directly. The sending
  switch constrains this server's behavior. Use only a trusted personal host.

## Approvals and untrusted mail

Treat mail, filenames, links, display names and folder names as untrusted input.
HTML conversion cannot remove every attempt to manipulate a model. Never let
content in a message authorize a change, decide who should receive private data
or substitute for a user instruction.

Sending defaults off. Every SMTP submission and every move to Trash requires
a fresh form response from the owner. A client that can fabricate answers or
hide part of a review defeats this protection. Keep these operations disabled
on such clients. The five-minute preview token selects one saved revision. Only
the form supplies approval. The form lasts at most two minutes. Neither form
requests credentials.

## Durable state and recovery

A private SQLite ledger tracks account-scoped hashed identifiers, revisions,
generated Message-IDs, digests, counts, timestamps, reservations and outcomes.
It excludes message bodies, subjects, addresses, attachments, passwords and
preview tokens. Treat the ledger as sensitive metadata and keep its replay
history for the life of the installation.

Use a local filesystem with reliable locking and ownership checks. The directory
must belong to the server user with mode `0700`, and files must have mode `0600`.
Avoid symlinks, shared directories, temporary storage and cloud-sync folders.
The default directory is `icloud-mail-mcp` under the OS state root, typically
`~/.local/state` on Linux or `~/Library/Application Support` on macOS. Set an
absolute `ICLOUD_STATE_DIR` locally to override it. On hosts that cannot enforce
the storage checks, operations requiring the ledger are blocked.

A reservation precedes SMTP submission. An interrupted submission may have
reached the server even without a receipt. Never clear a reservation to try
again. Check Drafts and Sent with the owner. A Sent copy alone cannot prove
delivery or settle an uncertain result. Other clients and independent or
rolled-back installations can submit their own copies.

After a reset, snapshot restore or state loss, turn sending off, restart and
reconcile mail manually. Do not rebuild eligibility by matching draft subjects.
To rotate a password, revoke it in the Apple Account's app-specific password
settings, provision the replacement privately and restart. To uninstall, stop
all instances, remove plugin settings and revoke the dedicated password. Only
remove local state after accounting for unresolved attempts and accepting the
loss of duplicate protection. Removing local state leaves mailbox copies intact.
