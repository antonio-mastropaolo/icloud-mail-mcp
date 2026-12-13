import { createLogger } from "./logger.js";
import { main } from "./server.js";

try {
  await main();
} catch {
  createLogger().log({ event: "error", code: "INTERNAL_ERROR" });
  process.exitCode = 1;
}
