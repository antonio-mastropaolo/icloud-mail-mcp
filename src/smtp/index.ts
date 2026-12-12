import type { MailConfig } from "../config.js";
import type { Logger, Submitter } from "../contracts.js";
import { IcloudMailError } from "../errors.js";

export function createSmtpSubmitter(_config: MailConfig, _logger: Logger): Submitter {
  throw new IcloudMailError("NOT_IMPLEMENTED", { service: "smtp" });
}
