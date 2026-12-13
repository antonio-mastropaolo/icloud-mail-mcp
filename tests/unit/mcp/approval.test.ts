import type { ClientCapabilities, ElicitResult, ServerContext } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import { LIMITS, TIMEOUTS } from "../../../src/config.js";
import type { ApprovalRequest } from "../../../src/contracts.js";
import { createApprovalGateway } from "../../../src/mcp/approval.js";

const card: ApprovalRequest = {
  title: "Send this draft?",
  summary: 'To user@icloud.example\nSubject "test"\n\u202e```<a>',
  fields: [{ name: "approve_send", label: "Send this draft" }],
};
const supported = { elicitation: { form: {} } };
const accepted = { action: "accept", content: { approve_send: true } } as const;

function fixture(capabilities?: ClientCapabilities, deadlineMs?: number) {
  const controller = new AbortController();
  const now = vi.fn(() => 1000);
  const elicitInput = vi.fn<ServerContext["mcpReq"]["elicitInput"]>().mockResolvedValue(accepted);
  const request = { id: "invocation", signal: controller.signal, elicitInput };
  const gateway = createApprovalGateway(request, capabilities, { deadlineMs }, now);
  return { gateway, elicitInput, controller, now };
}

it("requires form support and never falls back to a URL or model-supplied approval", async () => {
  for (const capabilities of [undefined, {}, { elicitation: { url: {} } }]) {
    const { gateway, elicitInput } = fixture(capabilities);
    expect(gateway.available).toBe(false);
    expect(await gateway.requestApproval(card)).toBe("unsupported");
    expect(elicitInput).not.toHaveBeenCalled();
  }
});

it("binds a single escaped review and one required boolean to the originating request", async () => {
  const { gateway, elicitInput } = fixture(supported);
  expect(await gateway.requestApproval(card)).toBe("accept");
  expect(elicitInput).toHaveBeenCalledWith({
    mode: "form",
    message: expect.stringContaining('To user@icloud.example\nSubject "test"\n\\u202e\\u0060\\u0060\\u0060\\u003ca\\u003e'),
    requestedSchema: {
      type: "object", additionalProperties: false, required: ["approve_send"],
      properties: { approve_send: { type: "boolean", title: "Send this draft" } },
    },
  }, {
    relatedRequestId: "invocation", signal: expect.any(AbortSignal), timeout: TIMEOUTS.approvalMs,
  });
  await expect(gateway.requestApproval(card)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
  expect(elicitInput).toHaveBeenCalledTimes(1);
});

it("refuses ambiguous, missing, extra or non-boolean fields", async () => {
  const malformed: ElicitResult[] = [
    { action: "accept" },
    { action: "accept", content: { approve_move: true } },
    { action: "accept", content: { approve_send: true, other: false } },
    { action: "accept", content: { approve_send: "true" } },
    { action: "accept", content: { approve_send: 1 } },
  ];
  for (const result of malformed) {
    const { gateway, elicitInput } = fixture(supported);
    elicitInput.mockResolvedValue(result);
    await expect(gateway.requestApproval(card)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
  }
});

it("preserves refusals and consumes the challenge on every decision", async () => {
  for (const action of ["decline", "cancel", "accept"] as const) {
    const { gateway, elicitInput } = fixture(supported);
    elicitInput.mockResolvedValue({ action, content: { approve_send: action !== "accept" } });
    expect(await gateway.requestApproval(card)).toBe(action === "cancel" ? "cancel" : "decline");
    await expect(gateway.requestApproval(card)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
  }
});

it("uses the earliest request or preview deadline and ignores late acceptance", async () => {
  const { gateway, elicitInput, now } = fixture(supported, 1400);
  const decision = gateway.requestApproval(card, { deadlineMs: 1100 });
  expect(elicitInput.mock.calls[0]?.[1]?.timeout).toBe(100);
  now.mockReturnValue(1100);
  await expect(decision).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });
  const expired = fixture(supported, 1000);
  await expect(expired.gateway.requestApproval(card)).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });
  expect(expired.elicitInput).not.toHaveBeenCalled();
});

it("propagates cancellation without forwarding private reasons or accepting a late response", async () => {
  const { gateway, elicitInput, controller } = fixture(supported);
  const decision = gateway.requestApproval(card);
  controller.abort("private reason");
  const signal = elicitInput.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).not.toBe("private reason");
  expect(await decision).toBe("cancel");
});

it("counts escaped bytes and rejects oversized cards before elicitation", async () => {
  const { gateway, elicitInput } = fixture(supported);
  const summary = "<".repeat(Math.ceil(LIMITS.reviewBytes / 6));
  await expect(gateway.requestApproval({ ...card, summary })).rejects.toMatchObject({
    code: "LIMIT_EXCEEDED", service: "approval",
  });
  expect(elicitInput).not.toHaveBeenCalled();
});
