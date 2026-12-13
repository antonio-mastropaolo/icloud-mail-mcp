import {
  InMemoryTransport, isJSONRPCRequest, isJSONRPCResultResponse, type JSONRPCMessage,
} from "@modelcontextprotocol/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { loadConfig, TIMEOUTS } from "../../../src/config.js";
import {
  TOOL_ANNOTATIONS, TOOL_NAMES, type Ledger, type MailStore, type Submitter, type ToolDefinition,
} from "../../../src/contracts.js";
import { IcloudMailError } from "../../../src/errors.js";
import { orderedTools } from "../../../src/mcp/registry.js";
import { MailServer } from "../../../src/mcp/server.js";
import { createSession } from "../../../src/mcp/session.js";

function catalog(handler: ToolDefinition["handler"]): ToolDefinition[] {
  return TOOL_NAMES.map(name => ({
    name, title: name, description: "Offline fixture", annotations: TOOL_ANNOTATIONS[name],
    inputSchema: z.strictObject({ check: z.boolean().default(false) }),
    outputSchema: z.strictObject({ value: z.boolean() }),
    handler,
  }));
}

async function connect(handler: ToolDefinition["handler"], configured = true) {
  const logger = { log: vi.fn() };
  const actions: string[] = [];
  const factories = {
    store: vi.fn(() => ({
      async close(): Promise<void> { actions.push("imap"); throw new Error("private diagnostic"); },
    } as MailStore)),
    submitter: vi.fn(() => ({
      async close() { actions.push("smtp"); },
    } as Submitter)),
    ledger: vi.fn(() => ({
      async close() { actions.push("ledger"); },
    } as Ledger)),
  };
  const config = loadConfig(configured ? {
    ICLOUD_EMAIL: "user@icloud.example", ICLOUD_APP_PASSWORD: "fake-only",
    ICLOUD_ALLOW_SEND: "true", ICLOUD_IMAP_HOST: "127.0.0.1", ICLOUD_SMTP_HOST: "127.0.0.1",
  } : {});
  const session = createSession(config, logger, factories);
  const server = new MailServer(session, catalog(handler).reverse(), logger);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  onTestFinished(() => server.close());
  await client.start();
  await server.connect(transport);
  async function exchange(message: JSONRPCMessage) {
    const next = new Promise<JSONRPCMessage>(resolve => { client.onmessage = resolve; });
    await client.send(message);
    return next;
  }
  let id = 0;
  const request = (method: string, params: Record<string, unknown>) =>
    exchange({ jsonrpc: "2.0", id: ++id, method, params });
  const call = (name: string, args: unknown = {}) => request("tools/call", { name, arguments: args });
  const init = await request("initialize", {
    protocolVersion: "2025-11-25", clientInfo: { name: "offline", version: "1" },
    capabilities: { elicitation: { form: {} } },
  });
  expect(init).toMatchObject({
    result: { serverInfo: { name: "icloud-mail-mcp" }, instructions: expect.stringContaining("Trash") },
  });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { request, call, client, exchange, factories, logger, actions, server };
}

it("rejects missing, duplicate, extra or substituted tools at startup", () => {
  const tools = catalog(vi.fn());
  const other = { ...tools[0]!, name: "unknown" } as unknown as ToolDefinition;
  expect(() => orderedTools(tools.slice(1))).toThrow();
  expect(() => orderedTools([...tools.slice(1), tools[1]!])).toThrow();
  expect(() => orderedTools([...tools, other])).toThrow();
  expect(() => orderedTools([...tools.slice(1), other])).toThrow();
});

it("discovers exactly the catalog without credentials and fails before creating adapters", async () => {
  const handler = vi.fn();
  const { request, call, factories, server } = await connect(handler, false);
  const list = await request("tools/list", {});
  expect(list).toMatchObject({ result: { tools: TOOL_NAMES.map(name => ({
    name, annotations: TOOL_ANNOTATIONS[name],
    inputSchema: { type: "object", additionalProperties: false },
    outputSchema: { type: "object", oneOf: [{}, {}] },
  })) } });
  expect(await call("account_status")).toMatchObject({
    result: { isError: true, structuredContent: { ok: false, error: { code: "CONFIG_REQUIRED" } } },
  });
  await server.close();
  expect(handler).not.toHaveBeenCalled();
  for (const factory of Object.values(factories)) expect(factory).not.toHaveBeenCalled();
});

it("handles arguments, outputs and unexpected exceptions without returning SDK diagnostics", async () => {
  const marker = "user@icloud.example";
  const handler = vi.fn<ToolDefinition["handler"]>()
    .mockImplementationOnce(async input => ({ value: input.check }))
    .mockResolvedValueOnce({ value: marker })
    .mockRejectedValueOnce(new Error(marker))
    .mockRejectedValueOnce(new IcloudMailError("BUSY", { retryable: true }));
  const { call, logger } = await connect(handler);
  const invalid = await call("account_status", { [marker]: true });
  expect(invalid).toMatchObject({
    result: { isError: true, structuredContent: { ok: false, error: { code: "INVALID_ARGUMENT" } } },
  });
  expect(await call("account_status", { ["__proto__"]: true })).toMatchObject({
    result: { isError: true, structuredContent: { error: { code: "INVALID_ARGUMENT" } } },
  });
  const unknown = await call(marker);
  expect(unknown).toMatchObject({ error: { code: -32602 } });
  expect(handler).not.toHaveBeenCalled();
  const ok = await call("account_status");
  expect(ok).toMatchObject({
    result: {
      isError: false, structuredContent: { ok: true, data: { value: false } },
      content: [{ type: "text", text: '{"ok":true,"data":{"value":false}}' }],
    },
  });
  const badOutput = await call("account_status");
  const exception = await call("account_status");
  for (const result of [badOutput, exception]) {
    expect(result).toMatchObject({
      result: { isError: true, structuredContent: { error: { code: "INTERNAL_ERROR" } } },
    });
  }
  expect(await call("flag")).toMatchObject({
    result: { structuredContent: { error: { code: "BUSY", retryable: false } } },
  });
  expect(JSON.stringify([invalid, unknown, badOutput, exception, logger.log.mock.calls])).not.toContain(marker);
});

it("uses the SDK's correlated form response and ignores an unrelated acceptance", async () => {
  const { call, exchange, client } = await connect(async (_, ctx) => {
    const answer = await ctx.approval.requestApproval({
      title: "Trash?", summary: "Review this message",
      fields: [{ name: "approve_move", label: "Move to Trash" }],
    });
    return { value: answer === "accept" };
  });
  for (const approved of [false, true]) {
    const card = await call("move_message");
    if (!isJSONRPCRequest(card)) throw new Error("Missing form request");
    expect(card).toMatchObject({
      method: "elicitation/create",
      params: { mode: "form", requestedSchema: { required: ["approve_move"] } },
    });
    await client.send({
      jsonrpc: "2.0", id: 123456, result: { action: "accept", content: { approve_move: true } },
    });
    const response = await exchange({
      jsonrpc: "2.0", id: card.id, result: { action: "accept", content: { approve_move: approved } },
    });
    expect(response).toMatchObject({ result: { structuredContent: { ok: true, data: { value: approved } } } });
  }
});

it("cancels the pending form with the parent request without echoing private reasons", async () => {
  const decisions: string[] = [];
  const { exchange, logger } = await connect(async (_, ctx) => {
    decisions.push(await ctx.approval.requestApproval({
      title: "Send this draft?", summary: "Review the draft",
      fields: [{ name: "approve_send", label: "Send" }],
    }));
    return { value: true };
  });
  const card = await exchange({
    jsonrpc: "2.0", id: "active", method: "tools/call", params: { name: "send_draft" },
  });
  if (!isJSONRPCRequest(card)) throw new Error("Missing form request");
  const reason = "user@icloud.example";
  const cancelled = await exchange({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "active", reason },
  });
  expect(cancelled).toMatchObject({ method: "notifications/cancelled", params: { requestId: card.id } });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(decisions).toEqual(["cancel"]);
  expect(JSON.stringify([cancelled, logger.log.mock.calls])).not.toContain(reason);
});

it("interrupts a pending read at its deadline and lets the handler classify the failure", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const { call } = await connect(async (_, ctx) => {
    if (ctx.deadlineMs !== ctx.now() + TIMEOUTS.readMs) throw new Error("Wrong deadline");
    await new Promise<void>(resolve => ctx.signal?.addEventListener("abort", () => resolve(), { once: true }));
    throw new IcloudMailError("TIMEOUT", { retryable: true, service: "imap" });
  });
  const result = call("get_message");
  await vi.advanceTimersByTimeAsync(TIMEOUTS.readMs);
  expect(await result).toMatchObject({
    result: { structuredContent: { error: { code: "TIMEOUT", retryable: true, service: "imap" } } },
  });
});

it("shares only lazily requested adapters and drains in-flight work before closing the ledger", async () => {
  let cancelled = false;
  const { call, factories, actions, client, server } = await connect(async (_, ctx) => {
    if ("requireCredentials" in ctx.config) throw new Error("Exposed credentials");
    if (!ctx.deadlineMs || ctx.deadlineMs > ctx.now() + TIMEOUTS.draftWriteMs) throw new Error("Missing deadline");
    void ctx.store;
    void ctx.submitter;
    void ctx.ledger;
    if (actions.length) {
      await new Promise<void>(resolve => ctx.signal?.addEventListener("abort", () => resolve(), { once: true }));
      cancelled = true;
      actions.push("outcome");
    }
    return { value: true };
  });
  expect(isJSONRPCResultResponse(await call("send_draft"))).toBe(true);
  actions.push("started");
  await client.send({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "send_draft" } });
  await new Promise<void>(resolve => setImmediate(resolve));
  await client.close();
  await server.close();
  expect(cancelled).toBe(true);
  expect(actions).toEqual(["started", "imap", "smtp", "outcome", "ledger"]);
  for (const factory of Object.values(factories)) expect(factory).toHaveBeenCalledTimes(1);
});
