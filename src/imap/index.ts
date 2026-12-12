import type { MailConfig } from "../config.js";
import type { Logger, MailStore } from "../contracts.js";
import { IcloudMailError } from "../errors.js";

export function createImapMailStore(_config: MailConfig, _logger: Logger): MailStore {
  throw new IcloudMailError("NOT_IMPLEMENTED", { service: "imap" });
}
