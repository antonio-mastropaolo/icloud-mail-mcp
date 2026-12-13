import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { LIMITS } from "../../../src/config.js";
import { IcloudMailError } from "../../../src/errors.js";
import { createLogger } from "../../../src/logger.js";
import { errorResult, resultSchema, successResult } from "../../../src/mcp/results.js";

const schema = resultSchema(z.strictObject({ text: z.string() }));

it("publishes two disjoint object branches and enforces strict output", () => {
  expect(schema.toJSONSchema()).toMatchObject({ type: "object", oneOf: [{}, {}] });
  const success = successResult(schema, { text: "hello" });
  expect(success.content).toEqual([{ type: "text", text: '{"ok":true,"data":{"text":"hello"}}' }]);
  expect(success.isError).toBe(false);
  const failure = errorResult(new IcloudMailError("CAPABILITY_UNAVAILABLE"));
  expect(failure.isError).toBe(true);
  expect(schema.parse(failure.structuredContent)).toMatchObject({
    ok: false, error: { code: "CAPABILITY_UNAVAILABLE", hint: expect.any(String) },
  });
  expect(schema.safeParse({ ...failure.structuredContent, data: { text: "extra" } }).success).toBe(false);
  expect(() => successResult(schema, { text: "hello", private: true })).toThrow();
});

it("counts the full UTF-8 JSON envelope and never clips an oversized result", () => {
  const overhead = Buffer.byteLength(JSON.stringify({ ok: true, data: { text: "" } }));
  const text = "📬" + "x".repeat(LIMITS.resultBytes - overhead - 4);
  const success = successResult(schema, { text });
  expect(Buffer.byteLength(success.content[0]!.text)).toBe(LIMITS.resultBytes);
  expect(() => successResult(schema, { text: text + "x" })).toThrowError(
    expect.objectContaining({ code: "LIMIT_EXCEEDED" }),
  );
});

it("uses the public error catalog, preserving effect and limiting retries to reads", () => {
  const busy = new IcloudMailError("BUSY", { retryable: true });
  expect(errorResult(busy, true).structuredContent.error.retryable).toBe(true);
  expect(errorResult(busy, false).structuredContent.error.retryable).toBe(false);
  Object.assign(busy, { message: "private", hint: "user@icloud.example" });
  expect(JSON.stringify(errorResult(busy, true))).not.toMatch(/private|icloud\.example/);
  const uncertain = new IcloudMailError("SEND_UNCERTAIN", { retryable: true });
  expect(errorResult(uncertain).structuredContent.error).toMatchObject({
    code: "SEND_UNCERTAIN", service: "smtp", retryable: false, effect: "unknown",
  });
  const unexpected = errorResult(new Error("private diagnostic user@icloud.example"));
  expect(unexpected.structuredContent.error).toMatchObject({
    code: "INTERNAL_ERROR", incident_id: expect.any(String),
  });
  expect(JSON.stringify(unexpected)).not.toMatch(/private diagnostic|icloud\.example/);
});

it("writes only safe data fields to stderr, without inspecting nested errors or getters", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const incident_id = randomUUID();
  const logger = createLogger();
  const read = vi.fn(() => "user@icloud.example");
  const event = {
    event: "tool" as const, tool: "account_status" as const, duration_ms: 42,
    code: "INTERNAL_ERROR" as const, incident_id, toJSON: read, error: new Error("private"),
    get effect(): never { read(); throw new Error("unexpected read"); },
  };
  logger.log(event);
  logger.log({
    event: "error", incident_id: Buffer.from("private").toString("base64"), retry_count: -1,
  });
  expect(read).not.toHaveBeenCalled();
  expect(stderr.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    { event: "tool", tool: "account_status", duration_ms: 42, code: "INTERNAL_ERROR", incident_id },
    { event: "error" },
  ]);
});
