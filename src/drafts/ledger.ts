import type { Config } from "../config.js";
import type { Ledger, Logger } from "../contracts.js";
import { IcloudMailError } from "../errors.js";

export function createLedger(_config: Config, _logger: Logger): Ledger {
  throw new IcloudMailError("NOT_IMPLEMENTED");
}
