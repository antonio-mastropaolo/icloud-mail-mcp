import { randomUUID } from "node:crypto";
import tls from "node:tls";
import { SMTPServer, type SMTPServerOptions } from "smtp-server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { FrozenMessage, SubmissionClaim } from "../../../src/contracts.js";
import { sha256 } from "../../../src/mail/content.js";
import { envelopeHash } from "../../../src/drafts/policy.js";
import { createSmtpSubmitter } from "../../../src/smtp/index.js";
import { mintHandle } from "../../../src/types.js";
import { clockDate, logger, stable, user } from "../drafts/fixtures.js";
import { host, listen } from "../../support/loopback.js";
import { certificate } from "../../support/smtp.js";

const addresses = ["first@example.com", "hidden@example.com"];
const mid = `<${randomUUID()}@example.com>`;
const message: FrozenMessage = {
  envelope: { from: user, to: addresses },
  wire: Buffer.from(`From: ${user}\r\nTo: ${addresses[0]}\r\nMessage-ID: ${mid}\r\nSubject: Test\r\n\r\nBody\r\n`),
};
function claim(frozen = message): SubmissionClaim {
  return {
    stable_id: stable(1), revision: mintHandle("revision"), attempt_id: randomUUID(),
    reserved_at: clockDate, recipient_count: frozen.envelope.to.length,
    semantic_sha256: "1".repeat(64), internet_message_id: mid,
    wire_sha256: sha256(frozen.wire), envelope_sha256: envelopeHash(frozen.envelope),
  };
}

async function sink(options: SMTPServerOptions = {}, trust = true) {
  const events: string[] = [];
  const data: Buffer[] = [];
  const { key, cert } = certificate();
  const server = new SMTPServer({
    secure: false, logger: false, disableReverseLookup: true, key, cert, minVersion: "TLSv1.2",
    name: "localhost", closeTimeout: 200, socketTimeout: 3000,
    onSecure(_socket, _session, done) { events.push("secure"); done(); },
    onAuth(_auth, session, done) {
      events.push(session.secure ? "auth" : "insecure-auth");
      done(null, { user: "fixture" });
    },
    onMailFrom(_sender, _session, done) { events.push("mail"); done(); },
    onRcptTo(recipient, _session, done) { events.push(recipient.address); done(); },
    onData(stream, _session, done) {
      events.push("data");
      stream.on("data", chunk => data.push(chunk));
      stream.on("end", () => done(null, "OK"));
    },
    ...options,
  });
  server.on("error", () => { events.push("error"); });
  const fixture = await listen(server.server);
  onTestFinished(() => fixture.close());
  const config = loadConfig({
    ICLOUD_EMAIL: user, ICLOUD_APP_PASSWORD: "synthetic", ICLOUD_ALLOW_SEND: "true",
    ICLOUD_SMTP_HOST: host, ICLOUD_SMTP_PORT: fixture.port,
  });
  const tls = { ...config.smtp.tls, servername: "localhost", ...(trust ? { ca: cert } : {}) };
  const client = createSmtpSubmitter({ ...config, smtp: { ...config.smtp, tls } }, logger);
  onTestFinished(() => client.close());
  return { client, events, data };
}

describe("single-attempt Nodemailer SMTP on an isolated loopback fixture", () => {
  it("opens no socket when disabled or missing a successful probe", async () => {
    const config = loadConfig({ ICLOUD_EMAIL: user, ICLOUD_APP_PASSWORD: "synthetic", ICLOUD_SMTP_HOST: "127.0.0.1" });
    const disabled = createSmtpSubmitter(config, logger);
    await expect(disabled.probe()).rejects.toMatchObject({ code: "SEND_DISABLED" });
    await expect(disabled.submit(claim(), message)).rejects.toMatchObject({ code: "SEND_DISABLED" });
    const { client, events } = await sink();
    await expect(client.submit(claim(), message)).rejects.toMatchObject({ code: "SEND_BLOCKED" });
    expect(events).toEqual([]);
  });

  it("requires STARTTLS and a verified certificate before AUTH", async () => {
    for (const trust of [true, false]) {
      const fixture = await sink(trust ? { disabledCommands: ["STARTTLS"] } : {}, trust);
      await expect(fixture.client.probe()).rejects.toMatchObject({ code: "TLS_ERROR", service: "smtp" });
      expect(fixture.events).not.toContain("auth");
      expect(fixture.events).not.toContain("insecure-auth");
      expect(fixture.client.authenticated).toBe(false);
    }
  });

  it("latches permanent authentication refusal and discards server diagnostics", async () => {
    const auth = vi.fn<NonNullable<SMTPServerOptions["onAuth"]>>((_auth, _session, done) =>
      done(Object.assign(new Error("private@example.com"), { responseCode: 535 })));
    const { client } = await sink({ onAuth: auth });
    await expect(client.probe()).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(client.probe()).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(auth).toHaveBeenCalledOnce();
  });

  it("probes AUTH only, then uses a fresh TLS connection, explicit envelope and exact frozen bytes", async () => {
    const { client, events, data } = await sink();
    await client.probe();
    expect(events).toEqual(["secure", "auth"]);
    expect(client.authenticated).toBe(true);
    await expect(client.submit(claim(), message)).resolves.toMatchObject({
      state: "accepted", accepted_count: 2, rejected_count: 0,
    });
    expect(events).toEqual(["secure", "auth", "secure", "auth", "mail", ...addresses, "data"]);
    expect(Buffer.concat(data)).toEqual(message.wire);
  });

  it("rejects mutated envelope, wire digest and private headers before a second connection", async () => {
    const { client, events } = await sink();
    await client.probe();
    const privateMail = { ...message, wire: Buffer.concat([Buffer.from("Resent-Bcc: private@example.com\r\n"), message.wire]) };
    await expect(client.submit(claim(), { ...message, wire: privateMail.wire })).rejects.toMatchObject({ code: "SEND_BLOCKED" });
    await expect(client.submit(claim(privateMail), privateMail)).rejects.toMatchObject({ code: "SEND_BLOCKED" });
    await expect(client.submit(claim(), { ...message, envelope: { from: user, to: [...addresses].reverse() } }))
      .rejects.toMatchObject({ code: "SEND_BLOCKED" });
    expect(events).toEqual(["secure", "auth"]);
  });

  it.each([false, true])("distinguishes partial and all-recipient rejection (reject all = %s)", async all => {
    const { client, events } = await sink({
      onRcptTo(address, _session, done) {
        if (all || address.address === addresses[1]) done(Object.assign(new Error("refused"), { responseCode: 550 }));
        else done();
      },
    });
    await client.probe();
    const result = await client.submit(claim(), message);
    if (all) expect(result).toEqual({ state: "rejected" });
    else expect(result).toMatchObject({
      state: "partial", accepted_count: 1, rejected_count: 1, rejected_recipients: [addresses[1]],
    });
    expect(events.filter(event => event === "data")).toHaveLength(all ? 0 : 1);
  });

  it("honors the server SIZE limit without DATA", async () => {
    const { client, events } = await sink({ size: 8 });
    await client.probe();
    await expect(client.submit(claim(), message)).resolves.toEqual({ state: "rejected" });
    expect(events).not.toContain("data");
  });

  it.each(["reject", "disconnect", "timeout", "abort"] as const)("classifies final response %s without another DATA", async mode => {
    const controller = new AbortController();
    let count = 0;
    const transport = vi.spyOn(tls, "connect");
    const { client } = await sink({
      onData(stream, _session, done) {
        count++;
        stream.resume();
        stream.once("end", () => {
          if (mode === "reject") done(Object.assign(new Error("refused"), { responseCode: 554 }));
          if (mode === "abort") controller.abort();
          if (mode === "disconnect") {
            // Drop the client socket before the final reply arrives.
            const current = transport.mock.results.at(-1);
            if (current?.type === "return") current.value.destroy();
          }
        });
      },
    });
    await client.probe();
    const outcome = await client.submit(claim(), message, { signal: controller.signal, deadlineMs: Date.now() + (mode === "timeout" ? 1000 : 2500) });
    expect(outcome.state).toBe(mode === "reject" ? "rejected" : "uncertain");
    expect(count).toBe(1);
  });
});
