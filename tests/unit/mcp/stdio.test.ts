import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { MailStdioTransport } from "../../../src/mcp/stdio.js";

it("preserves client request IDs but never coerces form reply IDs or drops extra fields", async () => {
  const stdin = new PassThrough();
  const transport = new MailStdioTransport(stdin, new PassThrough());
  const messages: unknown[] = [];
  transport.onmessage = message => messages.push(message);
  await transport.start();
  try {
    const request = { jsonrpc: "2.0", id: "0", method: "tools/list" };
    const result = { action: "accept", content: { approve_send: true } };
    const reply = { jsonrpc: "2.0", id: 0, result };
    for (const frame of [
      request, { ...reply, id: "0" }, { ...reply, id: "" },
      { ...reply, result: { ...result, content: { ...result.content, ["__proto__"]: false } } },
      reply,
    ]) stdin.write(JSON.stringify(frame) + "\n");
    expect(messages).toEqual([
      request, { jsonrpc: "2.0", id: 0, error: { code: -32602, message: "Invalid form response" } }, reply,
    ]);
  } finally {
    await transport.close();
  }
});
