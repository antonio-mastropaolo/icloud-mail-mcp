import { once } from "node:events";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { expect, it } from "vitest";
import { z } from "zod";
import { TOOL_ANNOTATIONS, TOOL_NAMES } from "../../src/contracts.js";
import { errorSchema } from "../../src/errors.js";
import { startStdio } from "../support/stdio.js";

const protocolVersion = "2025-11-25";
const jsonSchema = z.looseObject({ type: z.literal("object") });
const toolList = z.object({
  tools: z.array(z.object({
    name: z.enum(TOOL_NAMES),
    inputSchema: jsonSchema,
    outputSchema: jsonSchema,
    annotations: z.object({
      readOnlyHint: z.boolean(),
      destructiveHint: z.boolean(),
      idempotentHint: z.boolean(),
      openWorldHint: z.boolean(),
    }),
  })).length(20),
  nextCursor: z.never().optional(),
});

const failure = z.object({
  isError: z.literal(true),
  structuredContent: z.strictObject({ ok: z.literal(false), error: errorSchema }),
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
});

// The SDK client isn't a dependency. Issue one request at a time and reject
// anything else on stdout, including diagnostics and mismatched response IDs.
async function exercise(settings: Record<string, string>, code: string, isolatedDir?: string) {
  const { child, stdin, stdout, stderr } = await startStdio(settings, isolatedDir);
  const exited = once(child, "close");
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  let frames = "";
  let diagnostics = "";
  stdout.setEncoding("utf8").on("data", (chunk: string) => { frames += chunk; });
  stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics += chunk; });
  const write = (method: string, params: object, id?: number) => {
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  };
  async function request(id: number, method: string, params: object) {
    write(method, params, id);
    const line = await lines.next();
    if (line.done) throw new Error(`Server closed stdout before replying to ${method}`);
    return z.object({
      jsonrpc: z.literal("2.0"),
      id: z.literal(id),
      result: z.record(z.string(), z.unknown()),
      error: z.never().optional(),
    }).parse(JSON.parse(line.value)).result;
  }

  try {
    const init = await request(1, "initialize", {
      protocolVersion, capabilities: {}, clientInfo: { name: "offline-contract", version: "1.0" },
    });
    expect(init).toMatchObject({
      protocolVersion,
      serverInfo: { name: "icloud-mail-mcp", version: "0.1.0" },
      capabilities: { tools: expect.any(Object) },
    });
    write("notifications/initialized", {});
    const { tools } = toolList.parse(await request(2, "tools/list", {}));
    expect(tools.map(tool => tool.name)).toEqual(TOOL_NAMES);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toEqual(TOOL_ANNOTATIONS[tool.name]);
    }

    const call = failure.parse(await request(3, "tools/call", { name: "account_status", arguments: {} }));
    expect(call.structuredContent.error).toMatchObject({
      code, service: "config", retryable: false, effect: "none",
    });
    expect(call.content[0].text).toBe(JSON.stringify(call.structuredContent));
    stdin.end();
    expect(await exited).toEqual([0, null]);
    expect((await lines.next()).done).toBe(true);
    await finished(stderr);
    expect(diagnostics).not.toContain("ExperimentalWarning");
    for (const value of Object.values(settings)) {
      for (const form of [value, encodeURIComponent(value), Buffer.from(value).toString("base64")]) {
        expect(frames.includes(form) || diagnostics.includes(form)).toBe(false);
      }
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

it("initializes and lists exactly 20 tools from index.js alone without access to node_modules", async () => {
  const dir = mkdtempSync(resolve("tests/.standalone bundle-"));
  try {
    copyFileSync("dist/index.js", join(dir, "index.js"));
    await exercise({}, "CONFIG_REQUIRED", dir);
    expect(readdirSync(dir)).toEqual(["index.js"]);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}, 10_000);

it.each<{ settings: Record<string, string>; code: string }>([
  { settings: {}, code: "CONFIG_REQUIRED" },
  { settings: { ICLOUD_EMAIL: "user@icloud.example" }, code: "APP_PASSWORD_REQUIRED" },
  { settings: { ICLOUD_APP_PASSWORD: "synthetic-redaction-marker" }, code: "CONFIG_REQUIRED" },
])("discovers the whole catalog and returns a safe $code result", async ({ settings, code }) => {
  await exercise(settings, code);
}, 10_000);
