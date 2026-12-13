import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { IcloudMailError } from "./errors.js";

const KiB = 1024;
const MiB = 1024 * KiB;
const minute = 60_000;

export const LIMITS = Object.freeze({
  queueWaiters: 8,
  readRetries: 1,
  resultBytes: 64 * KiB,
  reviewBytes: 8 * KiB,
  pageDefault: 10,
  pageMax: 50,
  snippetDefaultChars: 120,
  snippetMaxChars: 240,
  readDefaultChars: 4_000,
  readMaxChars: 16_000,
  summarySubjectChars: 160,
  summaryNameChars: 80,
  searchTermChars: 256,
  searchDefaultDays: 30,
  searchWindowUids: 500,
  searchWindows: 4,
  searchCandidates: 200,
  threadCandidatesPerFolder: 100,
  lineBytes: 256 * KiB,
  literalBytes: 12 * MiB,
  responseBytes: 14 * MiB,
  headerBytes: 64 * KiB,
  mimeParts: 100,
  mimeDepth: 10,
  sourceBytes: 12 * MiB,
  textBytes: 2 * MiB,
  attachmentCount: 5,
  attachmentBytes: MiB,
  combinedAttachmentBytes: 5 * MiB,
  wireBytes: 12 * MiB,
  chunkDefaultBytes: 3_072,
  chunkMaxBytes: 6_144,
  addressChars: 254,
  recipients: 10,
  subjectChars: 255,
  draftBodyChars: 50_000,
  sendAttempts: 5,
  activeSubmissions: 1,
  activePreviews: 1,
});

export const TIMEOUTS = Object.freeze({
  queueMs: 5_000,
  lockMs: 5_000,
  imapConnectMs: 10_000,
  greetingMs: 5_000,
  commandMs: 15_000,
  readMs: 30_000,
  draftWriteMs: 60_000,
  imapSocketMs: 120_000,
  noopAfterMs: 30_000,
  idleDisconnectMs: 90_000,
  logoutMs: 2_000,
  smtpConnectMs: 15_000,
  smtpUploadMs: 30_000,
  smtpFinalMs: 10 * minute,
  sentFilingMs: 10_000,
  reconnectBaseMs: 500,
  reconnectMaxMs: 30_000,
  throttleBaseMs: minute,
  throttleMaxMs: 15 * minute,
  cursorMs: 15 * minute,
  attachmentMs: 10 * minute,
  previewMs: 5 * minute,
  approvalMs: 2 * minute,
  sendWindowMs: 10 * minute,
});

type Env = Readonly<Record<string, string | undefined>>;
const imapHost = "imap.mail.me.com";
const smtpHost = "smtp.mail.me.com";
const loopback = z.enum(["localhost", "127.0.0.1", "::1"]);
const port = z.string().regex(/^[1-9][0-9]{0,4}$/).transform(Number).pipe(z.int().max(65535));
const resolved = z.string().min(1).refine(value =>
  value.trim() === value && !/\p{Cc}|\p{Cf}|\$\{|\{\{|^\$\w+|^%\w+%$|^<.*>$/u.test(value),
);
const emailSchema = resolved.pipe(z.email().max(LIMITS.addressChars));
const passwordSchema = resolved.refine(value => value !== "ICLOUD_APP_PASSWORD");

// Test-only overrides must select a loopback host explicitly. A stray port or
// SECURE setting must never change the transport used with a production host.
const settingsSchema = z.object({
  ICLOUD_ALLOW_SEND: z.string().optional().transform(value => value === "true"),
  ICLOUD_STATE_DIR: resolved.refine(isAbsolute).optional(),
  ICLOUD_IMAP_HOST: z.union([z.literal(imapHost), loopback]).default(imapHost),
  ICLOUD_IMAP_PORT: port.default(993),
  ICLOUD_IMAP_SECURE: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  ICLOUD_SMTP_HOST: z.union([z.literal(smtpHost), loopback]).default(smtpHost),
  ICLOUD_SMTP_PORT: port.default(587),
}).refine(env =>
  (env.ICLOUD_IMAP_HOST !== imapHost || (env.ICLOUD_IMAP_PORT === 993 && env.ICLOUD_IMAP_SECURE)) &&
  (env.ICLOUD_SMTP_HOST !== smtpHost || env.ICLOUD_SMTP_PORT === 587),
);

function defaultStateDir(env: Env): string {
  const home = homedir();
  let root = join(home, ".local", "state");
  if (process.platform === "win32") {
    root = env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : join(home, "AppData", "Local");
  } else if (process.platform === "darwin") {
    root = join(home, "Library", "Application Support");
  } else if (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)) {
    root = env.XDG_STATE_HOME;
  }
  return join(root, "icloud-mail-mcp");
}

export type Account = Readonly<{ email: string; accountId: string }>;
export type Credentials = Account & Readonly<{ appPassword: string }>;

function tls(host: string) {
  return Object.freeze({ minVersion: "TLSv1.2", rejectUnauthorized: true, servername: host } as const);
}

// The cleartext IMAP test exception must never depend on DNS or a hosts file.
// Keep the configured name for certificate validation on secure connections.
function dialHost(host: string) {
  return host === "localhost" ? "127.0.0.1" : host;
}

/**
 * Capture once at startup. Validation failures are deferred to the first mail
 * operation, including when a test override is invalid. No filesystem or socket I/O.
 * Pass the full config only to mail adapters. Use publicConfig for tool contexts.
 */
export function loadConfig(env: Env = process.env) {
  const email = emailSchema.safeParse(env.ICLOUD_EMAIL);
  const password = passwordSchema.safeParse(env.ICLOUD_APP_PASSWORD);
  const settings = settingsSchema.safeParse(env);
  if (env === process.env) {
    delete process.env.ICLOUD_EMAIL;
    delete process.env.ICLOUD_APP_PASSWORD;
  }
  const options = settings.success ? settings.data : settingsSchema.parse({});
  const account = settings.success && email.success && Object.freeze({
    email: email.data,
    accountId: createHash("sha256").update(email.data.toLowerCase()).digest("hex"),
  });

  function requireCredentials(): Credentials {
    if (!account) throw new IcloudMailError("CONFIG_REQUIRED");
    if (!password.success) throw new IcloudMailError("APP_PASSWORD_REQUIRED");
    return Object.freeze({ ...account, appPassword: password.data });
  }

  function requireAccount(): Account {
    const { email, accountId } = requireCredentials();
    return Object.freeze({ email, accountId });
  }

  return Object.freeze({
    requireAccount,
    requireCredentials,
    allowSend: options.ICLOUD_ALLOW_SEND,
    stateDir: options.ICLOUD_STATE_DIR ?? defaultStateDir(env),
    imap: Object.freeze({
      host: dialHost(options.ICLOUD_IMAP_HOST),
      port: options.ICLOUD_IMAP_PORT,
      secure: options.ICLOUD_IMAP_SECURE,
      tls: tls(options.ICLOUD_IMAP_HOST),
    }),
    smtp: Object.freeze({
      host: dialHost(options.ICLOUD_SMTP_HOST),
      port: options.ICLOUD_SMTP_PORT,
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
      opportunisticTLS: false,
      tls: tls(options.ICLOUD_SMTP_HOST),
    } as const),
    limits: LIMITS,
    timeouts: TIMEOUTS,
  });
}

export type MailConfig = ReturnType<typeof loadConfig>;
export type Config = Omit<MailConfig, "requireCredentials">;

export function publicConfig({ requireCredentials: _credentials, ...config }: MailConfig): Config {
  return Object.freeze(config);
}
