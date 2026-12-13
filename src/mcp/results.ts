import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { LIMITS } from "../config.js";
import { asIcloudMailError, errorSchema, IcloudMailError, toToolError } from "../errors.js";

export function resultSchema(data: z.ZodObject) {
  return z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), data }),
    z.strictObject({ ok: z.literal(false), error: errorSchema }),
  ]).meta({ type: "object" });
}

export function successResult(schema: ReturnType<typeof resultSchema>, data: unknown) {
  // Parse here so invalid handler output never reaches the SDK's diagnostic text.
  const structuredContent = schema.parse({ ok: true, data });
  const text = JSON.stringify(structuredContent);
  if (Buffer.byteLength(text) > LIMITS.resultBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  return {
    isError: false,
    structuredContent,
    content: [{ type: "text", text }],
  } satisfies CallToolResult;
}

export function errorResult(error: unknown, readOnly = false) {
  // The SDK skips output validation for errors. Validate the details and take
  // both public strings from the catalog even if a caught Error was mutated.
  try {
    const details = errorSchema.parse(asIcloudMailError(error).toJSON());
    const result = toToolError(new IcloudMailError(details.code, details), readOnly);
    if (Buffer.byteLength(result.content[0]!.text) <= LIMITS.resultBytes) return result;
  } catch {
    // A malformed exception must not generate a second, unredacted exception.
  }
  return toToolError(undefined);
}
