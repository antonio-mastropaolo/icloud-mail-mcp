import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadConfig, publicConfig } from "../../../src/config.js";
import type { ApprovalGateway, ToolContext, ToolName } from "../../../src/contracts.js";
import { createLedger } from "../../../src/drafts/ledger.js";
import { createImapMailStore } from "../../../src/imap/index.js";
import { createServer } from "../../../src/mcp/server.js";
import { MailStdioTransport } from "../../../src/mcp/stdio.js";
import { createSmtpSubmitter } from "../../../src/smtp/index.js";
import { draftTools } from "../../../src/tools/drafts.js";
import { readTools } from "../../../src/tools/read.js";
import { sendTools } from "../../../src/tools/send.js";
import type { AccountStatus, DraftDetail, DraftSummary, Page, SavedDraft, SendPreview, SendReceipt } from "../../../src/types.js";
import { imapFixture } from "../../support/imap.js";
import { email, host, logger, password } from "../../support/loopback.js";
import { smtpFixture } from "../../support/smtp.js";
import { invoke } from "../../support/tools.js";

const fields = {
  to: ["reader@example.com"], bcc: ["private@example.com"],
  subject: "Review agenda", body: "Please review the agenda before Friday.",
};

type FixtureOptions = Parameters<typeof smtpFixture>[0] & { untrusted?: boolean };

async function connections(allow?: string, options?: FixtureOptions) {
  const imap = await imapFixture();
  onTestFinished(() => imap.close());
  const sink = await smtpFixture(options);
  onTestFinished(() => sink.close());
  const dir = mkdtempSync(resolve("tests/.smtp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const base = loadConfig({
    ICLOUD_EMAIL: email, ICLOUD_APP_PASSWORD: password, ICLOUD_ALLOW_SEND: allow,
    ICLOUD_STATE_DIR: dir, ICLOUD_SMTP_HOST: host, ICLOUD_SMTP_PORT: sink.port,
    ICLOUD_IMAP_HOST: host, ICLOUD_IMAP_PORT: imap.port, ICLOUD_IMAP_SECURE: "false",
  });
  // Inject only the fixture's trust root, without a process-wide TLS override.
  const tls = { ...base.smtp.tls, servername: "localhost", ca: options?.untrusted ? undefined : sink.cert };
  const config = { ...base, smtp: { ...base.smtp, tls } };
  return { imap, sink, config };
}

async function context(allow?: string, options?: FixtureOptions) {
  const { imap, sink, config } = await connections(allow, options);
  const submitter = createSmtpSubmitter(config, logger);
  onTestFinished(() => submitter.close());
  const ledger = createLedger(publicConfig(config), logger);
  onTestFinished(() => ledger.close());
  const store = createImapMailStore(config, logger);
  onTestFinished(() => store.close());
  const requestApproval = vi.fn<ApprovalGateway["requestApproval"]>().mockResolvedValue("decline");
  let now = Date.now();
  const ctx: ToolContext = {
    config: publicConfig(config), store, submitter, ledger, logger, now: () => now,
    approval: { available: true, requestApproval },
  };
  return { imap, sink, ctx, config, requestApproval, advance: (ms: number) => { now += ms; } };
}

async function setup(allow?: string, options?: FixtureOptions) {
  const fixture = await context(allow, options);
  const { ctx } = fixture;
  const { draft } = await invoke<SavedDraft>(draftTools, ctx, "create_draft", fields);
  expect(draft).toMatchObject({ revision_state: "current", submission: "unattempted" });
  const key = { draft_id: draft.draft_id, revision: draft.revision };
  const probe = () => invoke<AccountStatus>(readTools, ctx, "account_status", { check_smtp: true });
  const preview = () => invoke<SendPreview>(sendTools, ctx, "send_draft", { ...key, action: "preview" });
  const confirm = (review: SendPreview) => invoke<SendReceipt>(sendTools, ctx, "send_draft", {
    ...key, action: "confirm", confirmation_token: review.confirmation_token, confirm_subject: fields.subject,
  });
  return { ...fixture, key, probe, preview, confirm };
}

it("keeps new drafts and reads usable without SQLite but never allows submission", async () => {
  const load = process.getBuiltinModule;
  vi.spyOn(process, "getBuiltinModule").mockImplementation(id => id === "node:sqlite" ? undefined : load(id));
  const { ctx, imap, sink } = await context("true");
  const status = await invoke<AccountStatus>(readTools, ctx, "account_status", {});
  expect(status).toMatchObject({ can_save_draft: true, can_update_draft: false, send_ready: false });
  const saved = await invoke<SavedDraft>(draftTools, ctx, "create_draft", fields);
  const { draft_id, revision } = saved.draft;
  expect(saved.warnings.join(" ")).toContain("manually");
  const draft = await invoke<DraftDetail>(draftTools, ctx, "get_draft", { draft_id });
  expect(draft).toMatchObject({ revision, revision_state: "blocked", submission: "unknown", subject: fields.subject });
  await expect(invoke(sendTools, ctx, "send_draft", { draft_id, revision })).rejects.toMatchObject({
    code: "SEND_BLOCKED", hint: expect.stringContaining("node:sqlite"),
  });
  expect(imap.messages("Drafts")).toHaveLength(1);
  expect(ctx.approval.requestApproval).not.toHaveBeenCalled();
  expect(sink.events).toEqual([]);
});

it.each([undefined, "false", "TRUE"])("keeps SMTP entirely closed with opt-in %s", async allow => {
  const { sink, probe, preview, requestApproval } = await setup(allow);
  expect(await probe()).toMatchObject({ smtp: "disabled", allow_send: false, send_ready: false });
  await expect(preview()).rejects.toMatchObject({ code: "SEND_DISABLED" });
  expect(requestApproval).not.toHaveBeenCalled();
  expect(sink.events).toEqual([]);
});

it("requires an authenticated STARTTLS probe and expires the token after five minutes", async () => {
  const { sink, probe, preview, confirm, advance, ctx, requestApproval } = await setup("true");
  await expect(preview()).rejects.toMatchObject({ code: "SEND_BLOCKED" });
  expect((await probe()).smtp).toBe("authenticated");
  const review = await preview();
  expect(review).toMatchObject({ state: "awaiting_confirmation", sent: false, preview: fields });
  expect(Date.parse(review.expires_at) - ctx.now()).toBe(300_000);
  advance(300_001);
  await expect(confirm(review)).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });
  expect(requestApproval).not.toHaveBeenCalled();
  expect(sink.events).toEqual(["CONNECT", "STARTTLS", "AUTH"]);
});

it("refuses a missing STARTTLS upgrade before authentication", async () => {
  const { sink, probe } = await setup("true", { disableStarttls: true });
  await expect(probe()).rejects.toMatchObject({ code: "TLS_ERROR" });
  expect(sink.events).toEqual(["CONNECT"]);
});

it("rejects an untrusted self-signed peer before authentication", async () => {
  const { sink, probe } = await setup("true", { untrusted: true });
  await expect(probe()).rejects.toMatchObject({ code: "TLS_ERROR" });
  expect(sink.events).not.toContain("AUTH");
  expect(sink.events).not.toContain("MAIL");
});

it("consumes a declined approval without starting a transaction or re-prompting", async () => {
  const { sink, probe, preview, confirm, requestApproval } = await setup("true");
  await probe();
  const review = await preview();
  await expect(confirm(review)).rejects.toMatchObject({ code: "CONFIRMATION_DECLINED" });
  await expect(confirm(review)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
  expect(requestApproval).toHaveBeenCalledTimes(1);
  const card = requestApproval.mock.calls[0]![0];
  expect(card.fields[0].name).toBe("approve_send");
  for (const value of [email, ...fields.to, ...fields.bcc, fields.subject, fields.body]) {
    expect(card.summary).toContain(value);
  }
  expect(sink.events).toEqual(["CONNECT", "STARTTLS", "AUTH"]);
});

it("stops before SMTP if another client changes persistent flags during review", async () => {
  const { imap, sink, probe, preview, confirm, requestApproval } = await setup("true");
  await probe();
  const review = await preview();
  requestApproval.mockImplementationOnce(async () => {
    imap.messages("Drafts")[0]!.flags.push("\\Answered");
    return "accept";
  });
  await expect(confirm(review)).rejects.toMatchObject({ code: "DRAFT_CHANGED" });
  await expect(confirm(review)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
  expect(sink.events).toEqual(["CONNECT", "STARTTLS", "AUTH"]);
});

it("submits once, keeps Bcc envelope-only and returns the durable receipt after reopening", async () => {
  const { imap, sink, probe, preview, confirm, ctx, key, config, requestApproval } = await setup("true");
  await probe();
  const review = await preview();
  requestApproval.mockResolvedValueOnce("accept");
  const receipt = await confirm(review);
  expect(receipt).toMatchObject({
    state: "smtp_accepted", accepted_count: 2, rejected_count: 0,
    already_accepted: false, sent_copy: "verified", draft_retained: true,
  });
  expect(sink.recipients).toEqual([...fields.to, ...fields.bcc]);
  expect(sink.messages[0]!.toString()).not.toMatch(/^(?:Resent-)?Bcc:|private@example\.com/im);
  expect(imap.messages("Drafts")).toHaveLength(1);
  expect(imap.messages("Drafts")[0]!.raw).toMatch(/^Bcc: private@example\.com/im);
  expect(imap.messages("Sent Messages")[0]!.raw).toBe(sink.messages[0]!.toString());
  await ctx.store.close();
  await ctx.ledger.close();
  const reopened = createLedger(ctx.config, logger);
  onTestFinished(() => reopened.close());
  const store = createImapMailStore(config, logger);
  onTestFinished(() => store.close());
  const next = { ...ctx, store, ledger: reopened };
  const page = await invoke<Page<DraftSummary>>(draftTools, next, "list_drafts", {});
  expect(page.items).toHaveLength(1);
  const { draft_id, revision, submission } = page.items[0]!;
  expect(draft_id).not.toBe(key.draft_id);
  expect(revision).toBe(key.revision);
  expect(submission).toBe("accepted");
  expect(await invoke<SendReceipt>(sendTools, next, "send_draft", { draft_id, revision })).toMatchObject({
    state: "smtp_accepted", already_accepted: true, internet_message_id: receipt.internet_message_id,
  });
  expect(sink.events).toEqual([
    "CONNECT", "STARTTLS", "AUTH", "CONNECT", "STARTTLS", "AUTH", "MAIL", "RCPT", "RCPT", "DATA",
  ]);
  expect(sink.messages).toHaveLength(1);
  expect(requestApproval).toHaveBeenCalledTimes(1);
  expect(imap.messages("Sent Messages")).toHaveLength(1);
  expect(sink.errors).toEqual([]);
});

it("keeps partial acceptance final and never files or resubmits it", async () => {
  const { imap, sink, probe, preview, confirm, requestApproval } = await setup("true", { reject: fields.bcc[0] });
  await probe();
  const review = await preview();
  requestApproval.mockResolvedValueOnce("accept");
  expect(await confirm(review)).toMatchObject({
    state: "smtp_partial", accepted_count: 1, rejected_count: 1, rejected_recipients: fields.bcc,
  });
  expect(await confirm(review)).toMatchObject({ state: "smtp_partial", already_accepted: true });
  expect(sink.messages).toHaveLength(1);
  expect(imap.messages("Sent Messages")).toHaveLength(0);
});

it("blocks a second submission when the connection drops after DATA", async () => {
  const { imap, sink, probe, preview, confirm, requestApproval } = await setup("true", { dropFinal: true });
  await probe();
  const review = await preview();
  requestApproval.mockResolvedValueOnce("accept");
  await expect(confirm(review)).rejects.toMatchObject({ code: "SEND_UNCERTAIN", effect: "unknown" });
  await expect(preview()).rejects.toMatchObject({ code: "SEND_UNCERTAIN" });
  expect(sink.messages).toHaveLength(1);
  expect(requestApproval).toHaveBeenCalledTimes(1);
  expect(imap.messages("Sent Messages")).toHaveLength(0);
});

it("preserves acceptance even if the single Sent filing fails", async () => {
  const { sink, probe, preview, confirm, ctx, requestApproval } = await setup("true");
  const file = vi.spyOn(ctx.store, "appendSent").mockRejectedValue(new Error("Fixture filing failure"));
  await probe();
  const review = await preview();
  requestApproval.mockResolvedValueOnce("accept");
  expect(await confirm(review)).toMatchObject({ state: "smtp_accepted", sent_copy: "unverified" });
  expect(await confirm(review)).toMatchObject({ state: "smtp_accepted", already_accepted: true });
  expect(sink.messages).toHaveLength(1);
  expect(file).toHaveBeenCalledTimes(1);
});

it("wires stdio, the actual registry, form elicitation, IMAP, SQLite and SMTP end to end", async () => {
  const { imap, sink, config } = await connections("true");
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createServer(config, logger);
  const frames = createInterface({ input: output })[Symbol.asyncIterator]();
  onTestFinished(async () => {
    await server.close();
    input.end();
    output.end();
  });
  await server.connect(new MailStdioTransport(input, output));
  const write = (message: object) => input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function read() {
    const line = await frames.next();
    if (line.done) throw new Error("Unexpected EOF");
    expect(line.value).not.toContain(password);
    return JSON.parse(line.value) as unknown;
  }
  let id = 1;
  write({
    id, method: "initialize",
    params: {
      protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} } },
      clientInfo: { name: "offline-test", version: "1" },
    },
  });
  expect(await read()).toMatchObject({ id, result: { protocolVersion: "2025-11-25" } });
  write({ method: "notifications/initialized" });
  function call(name: ToolName, args: object) {
    write({ id: ++id, method: "tools/call", params: { name, arguments: args } });
  }
  async function data() {
    const { result } = z.object({
      jsonrpc: z.literal("2.0"), id: z.literal(id), result: z.object({
        isError: z.literal(false), structuredContent: z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }),
        content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
      }),
    }).parse(await read());
    expect(result.content[0].text).toBe(JSON.stringify(result.structuredContent));
    return result.structuredContent.data;
  }
  call("account_status", { check_smtp: true });
  expect(await data()).toMatchObject({ form_available: true, send_ready: true, smtp: "authenticated" });
  call("create_draft", fields);
  const key = z.object({ draft_id: z.string(), revision: z.string() }).parse((await data()).draft);
  call("send_draft", { ...key, action: "preview" });
  const { confirmation_token } = await data();
  const confirm = { ...key, action: "confirm", confirm_subject: fields.subject, confirmation_token };
  call("send_draft", { ...confirm, approve_send: true });
  expect(await read()).toMatchObject({ id, result: { isError: true, structuredContent: { error: { code: "INVALID_ARGUMENT" } } } });
  call("send_draft", confirm);
  const card = z.object({
    method: z.literal("elicitation/create"), id: z.number(), params: z.object({
      mode: z.literal("form"), message: z.string(), requestedSchema: z.object({ required: z.tuple([z.literal("approve_send")]) }),
    }),
  }).parse(await read());
  expect(card.params.message).toContain(fields.bcc[0]);
  expect(card.params.message).not.toContain(confirmation_token);
  expect(sink.events).toEqual(["CONNECT", "STARTTLS", "AUTH"]);
  write({ id: card.id, result: { action: "accept", content: { approve_send: true } } });
  expect(await data()).toMatchObject({ state: "smtp_accepted", sent_copy: "verified", already_accepted: false });
  call("send_draft", confirm);
  expect(await data()).toMatchObject({ already_accepted: true });
  expect(sink.messages).toHaveLength(1);
  expect(imap.messages("Sent Messages")).toHaveLength(1);
});
