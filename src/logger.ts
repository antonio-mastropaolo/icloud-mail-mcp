import { z } from "zod";
import { TOOL_NAMES, type LogEvent, type Logger } from "./contracts.js";
import { ERROR_CODES, redact } from "./errors.js";

// Diagnostics are a closed vocabulary. In particular, never serialize the caller's
// object, its toJSON method, or an exception supplied by a mail library.
const count = z.int().nonnegative().optional().catch(undefined);
const fields = {
  event: z.enum(["startup", "shutdown", "tool", "connect", "disconnect", "retry", "error"]),
  tool: z.enum(TOOL_NAMES).optional().catch(undefined),
  duration_ms: count,
  retry_count: count,
  code: z.enum(ERROR_CODES).optional().catch(undefined),
  effect: z.enum(["none", "partial", "unknown"]).optional().catch(undefined),
  incident_id: z.uuidv4().transform(id => redact(id)).optional().catch(undefined),
} satisfies Record<keyof LogEvent, z.ZodType>;
const diagnostic = z.object(fields);

export function createLogger(): Logger {
  return {
    log(event) {
      try {
        const record = Object.fromEntries(Object.keys(fields).map(key =>
          [key, Object.getOwnPropertyDescriptor(event, key)?.value],
        ));
        const result = diagnostic.safeParse(record);
        if (result.success) process.stderr.write(JSON.stringify(result.data) + "\n");
      } catch {
        // Diagnostics are best effort, including after the host closes stderr.
      }
    },
  };
}
