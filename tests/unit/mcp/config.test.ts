import { expect, it, vi } from "vitest";
import { loadConfig, publicConfig } from "../../../src/config.js";
import { senderAllowed } from "../../../src/drafts/policy.js";

const settings = { ICLOUD_EMAIL: "user@icloud.example", ICLOUD_APP_PASSWORD: "synthetic-only" };

it("captures credentials once and excludes the password from tool configuration", () => {
  vi.stubEnv("ICLOUD_EMAIL", settings.ICLOUD_EMAIL);
  vi.stubEnv("ICLOUD_APP_PASSWORD", settings.ICLOUD_APP_PASSWORD);
  const config = loadConfig();
  expect(process.env.ICLOUD_EMAIL).toBeUndefined();
  expect(process.env.ICLOUD_APP_PASSWORD).toBeUndefined();
  const context = publicConfig(config);
  expect(context).not.toHaveProperty("requireCredentials");
  expect(context.requireAccount()).not.toHaveProperty("appPassword");
  expect(JSON.stringify(context)).not.toContain(settings.ICLOUD_APP_PASSWORD);
  expect(config.requireCredentials().appPassword).toBe(settings.ICLOUD_APP_PASSWORD);
});

it("uses fixed verified TLS endpoints and denies synthetic senders in production", () => {
  const config = loadConfig({ ...settings, ICLOUD_ENABLE_SEND: "true" });
  expect(config.allowSend).toBe(false);
  expect(senderAllowed(config)).toBe(false);
  expect(config.imap).toMatchObject({
    host: "imap.mail.me.com", port: 993, secure: true,
    tls: { servername: "imap.mail.me.com", minVersion: "TLSv1.2", rejectUnauthorized: true },
  });
  expect(config.smtp).toMatchObject({
    host: "smtp.mail.me.com", port: 587, secure: false,
    requireTLS: true, ignoreTLS: false, opportunisticTLS: false,
    tls: { servername: "smtp.mail.me.com", minVersion: "TLSv1.2", rejectUnauthorized: true },
  });
});

it("refuses endpoint changes outside the explicit loopback overrides before authentication", () => {
  for (const overrides of [
    { ICLOUD_IMAP_PORT: "143" }, { ICLOUD_IMAP_SECURE: "false" }, { ICLOUD_SMTP_PORT: "25" },
    { ICLOUD_IMAP_HOST: "mail.example.com" }, { ICLOUD_SMTP_HOST: "127.0.0.1.example.com" },
    { ICLOUD_IMAP_HOST: "0.0.0.0", ICLOUD_IMAP_SECURE: "false" },
    { ICLOUD_SMTP_HOST: "127.0.0.1", ICLOUD_SMTP_PORT: "65536" },
  ]) {
    const config = loadConfig({ ...settings, ICLOUD_ALLOW_SEND: "true", ...overrides });
    expect(config.allowSend).toBe(false);
    expect(config.requireCredentials).toThrowError(expect.objectContaining({ code: "CONFIG_REQUIRED" }));
  }
});

it("pins localhost to loopback and keeps STARTTLS and certificate verification mandatory", () => {
  const config = loadConfig({
    ...settings, ICLOUD_IMAP_HOST: "localhost", ICLOUD_IMAP_SECURE: "false", ICLOUD_SMTP_HOST: "localhost",
  });
  expect(config.imap).toMatchObject({ host: "127.0.0.1", secure: false, tls: { rejectUnauthorized: true } });
  expect(config.smtp).toMatchObject({
    host: "127.0.0.1", requireTLS: true, tls: { servername: "localhost", rejectUnauthorized: true },
  });
  expect(senderAllowed(config)).toBe(true);
});
