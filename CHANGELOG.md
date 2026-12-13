# Changelog

## 0.1.0

This initial release provides 20 tools for one iCloud Mail account per stdio
session. It includes a standalone Node.js bundle, the `mail` MCP server and the
`icloud-mail` companion skill.

- Discover the account and folders with `account_status` and `list_folders`.
- Search and read without marking messages read using `search_messages`,
  `get_message` and `get_thread`. Inspect files with `list_attachments` and
  retrieve selected chunks with `download_attachment`.
- Organize one message at a time with `mark`, `flag`, `unflag`, `move_message`
  and `archive`. Moves require native UID MOVE. Disposal requires a separate
  approval form and moves only the selected item to Trash.
- Save and inspect drafts with `create_draft`, `update_draft`, `list_drafts`,
  `get_draft`, `reply_as_draft` and `forward_as_draft`. Edits retain prior
  copies. Use `delete_draft` for approved cleanup.
- Keep `send_draft` disabled unless the owner sets `ICLOUD_ALLOW_SEND=true`.
  Submission requires a successful SMTP probe, a five-minute single-use preview
  token, an exact subject match, owner approval and a durable SQLite reservation.
  Report partial acceptance and Sent filing separately. Never retry uncertain
  submissions or resend after filing failure.
- Keep reading and new draft saves available without `node:sqlite`. Check
  standalone stdio discovery and run local mail tests in memory and over
  loopback TCP in Node 22 and 24 CI.
