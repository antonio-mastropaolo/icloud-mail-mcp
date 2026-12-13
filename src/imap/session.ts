import { ImapFlow, type ImapFlowError, type MailboxObject } from "imapflow";
import { LIMITS, TIMEOUTS, type MailConfig } from "../config.js";
import type { CallOptions, Logger } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import type { FolderId, FolderInfo, FolderRole, MessageId } from "../types.js";
import { Directory } from "./folders.js";
import { Handles, validUid } from "./ids.js";

function transient(code: "BUSY" | "UNAVAILABLE" | "TIMEOUT") {
  return new IcloudMailError(code, { service: "imap", retryable: true });
}

export function imapError(error: unknown): IcloudMailError {
  if (error instanceof IcloudMailError) return error;
  const err = (error ?? {}) as ImapFlowError;
  const code = err.code ?? "";
  const status = err.serverResponseCode?.toUpperCase();
  if (err.tlsFailed || /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new IcloudMailError("TLS_ERROR");
  if (code === "ETHROTTLE" || status === "LIMIT" || status === "RATE" || status === "THROTTLED") {
    return new IcloudMailError("RATE_LIMITED", {
      service: "imap", retryable: true, retry_after_seconds: Math.ceil((err.throttleReset ?? 0) / 1000),
    });
  }
  if (status === "OVERQUOTA") return new IcloudMailError("QUOTA_EXCEEDED");
  if (status === "UNAVAILABLE" || status === "SERVERBUG") return transient("UNAVAILABLE");
  if (status === "AUTHENTICATIONFAILED" || (err.authenticationFailed && err.responseStatus === "NO")) {
    return new IcloudMailError("AUTH_FAILED");
  }
  if (code === "LockTimeout") return transient("BUSY");
  if (/TIMEOUT/.test(code)) return transient("TIMEOUT");
  if (status === "NONEXISTENT" || err.mailboxMissing || code === "NotFound") return new IcloudMailError("FOLDER_NOT_FOUND");
  if (/TooLarge|TooMany|Overflow|MAX_IMAP_NESTING/.test(code) || status === "APPENDLIMIT") {
    return new IcloudMailError("LIMIT_EXCEEDED");
  }
  if (code === "InvalidSearchResponse" || code === "InvalidSearchQuery" || status === "BADCHARSET") {
    return new IcloudMailError("SEARCH_UNSUPPORTED");
  }
  if (status === "NOPERM" || err.responseStatus === "NO") return new IcloudMailError("PERMISSION_DENIED");
  if (err.responseStatus === "BAD") return new IcloudMailError("CAPABILITY_UNAVAILABLE");
  return transient("UNAVAILABLE");
}

function rev2(client: ImapFlow) {
  return client.enabled.has("IMAP4REV2") ||
    (client.capabilities.has("IMAP4rev2") && !client.capabilities.has("IMAP4rev1"));
}

export function supports(client: ImapFlow, capability: "MOVE" | "UIDPLUS") {
  return client.capabilities.has(capability) || rev2(client);
}

type Scope = { signal: AbortSignal; until: number };

function check({ signal, until }: Scope) {
  if (signal.aborted || Date.now() >= until) throw transient("TIMEOUT");
}

// Interrupt the transport as well as rejecting the caller. The underlying
// promise remains observed even if a late callback arrives after the timeout.
async function bounded<T>(scope: Scope, ms: number, action: () => Promise<T>, interrupt: () => void) {
  check(scope);
  let timer: NodeJS.Timeout;
  let abort: () => void;
  const timeout = new Promise<never>((_, reject) => {
    abort = () => {
      reject(transient("TIMEOUT"));
      interrupt();
    };
    timer = setTimeout(abort, Math.min(ms, scope.until - Date.now()));
    scope.signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([timeout, action()]);
  } finally {
    clearTimeout(timer!);
    scope.signal.removeEventListener("abort", abort!);
  }
}

type Connection = {
  client: ImapFlow;
  nonSticky: boolean;
  failure?: IcloudMailError;
};

export type Selection = {
  folder: FolderInfo; box: MailboxObject; validity: string; nonSticky: boolean; epoch: number;
};
type Waiter = { start(): void; cancel(): void };

export class Session {
  readonly handles = new Handles();
  private readonly shutdown = new AbortController();
  private readonly waiters: Waiter[] = [];
  private current?: Connection;
  private busy = false;
  private idle?: NodeJS.Timeout;
  private lastUse = 0;
  private loginRefused = false;
  private reconnects = 0;
  private cooldown = 0;
  private throttleMs: number = TIMEOUTS.throttleBaseMs;

  constructor(private config: MailConfig, private logger: Logger) {}

  private async acquire(scope: Scope) {
    check(scope);
    if (!this.busy) {
      this.busy = true;
      return;
    }
    if (this.waiters.length >= LIMITS.queueWaiters) throw transient("BUSY");
    await new Promise<void>((resolve, reject) => {
      const remove = () => {
        clearTimeout(timer);
        scope.signal.removeEventListener("abort", waiter.cancel);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const waiter = {
        start() { remove(); resolve(); },
        cancel() { remove(); reject(transient("TIMEOUT")); },
      };
      const timer = setTimeout(() => {
        remove();
        reject(transient(Date.now() >= scope.until ? "TIMEOUT" : "BUSY"));
      }, Math.min(TIMEOUTS.queueMs, scope.until - Date.now()));
      this.waiters.push(waiter);
      scope.signal.addEventListener("abort", waiter.cancel, { once: true });
    });
  }

  private async connect(scope: Scope): Promise<Connection> {
    check(scope);
    if (this.loginRefused) throw new IcloudMailError("AUTH_FAILED");
    if (this.cooldown > Date.now()) {
      throw new IcloudMailError("RATE_LIMITED", {
        service: "imap", retryable: true, retry_after_seconds: Math.ceil((this.cooldown - Date.now()) / 1000),
      });
    }
    if (this.current?.client.usable) {
      const live = this.current.client;
      if (Date.now() - this.lastUse >= TIMEOUTS.noopAfterMs) {
        await bounded(scope, TIMEOUTS.commandMs, () => live.noop(), () => live.close());
      }
      if (this.current?.client.usable) return this.current;
    }
    this.current?.client.close();
    if (this.reconnects) {
      const delay = Math.random() * Math.min(TIMEOUTS.reconnectMaxMs, TIMEOUTS.reconnectBaseMs * 2 ** (this.reconnects - 1));
      let timer: NodeJS.Timeout;
      await bounded(scope, TIMEOUTS.reconnectMaxMs + 1,
        () => new Promise<void>(resolve => { timer = setTimeout(resolve, delay); }), () => clearTimeout(timer));
    }
    const { email, appPassword } = this.config.requireCredentials();
    const client = new ImapFlow({
      ...this.config.imap, auth: { user: email, pass: appPassword },
      logger: false, logRaw: false, emitLogs: false, doSTARTTLS: false,
      disableCompression: true, disableAutoIdle: true, disableBinary: true,
      connectionTimeout: TIMEOUTS.imapConnectMs, greetingTimeout: TIMEOUTS.greetingMs,
      socketTimeout: TIMEOUTS.imapSocketMs, maxLineLength: LIMITS.lineBytes,
      maxLiteralSize: LIMITS.literalBytes, maxResponseSize: LIMITS.responseBytes,
    });
    const connection: Connection = { client, nonSticky: false };
    // ImapFlow 2.12 exposes only tagged codes on 'response'. UIDNOTSTICKY
    // arrives in an untagged OK during SELECT. Use its parsed section table
    // without inspecting or logging raw protocol data.
    const { sectionHandlers } = client as ImapFlow & { sectionHandlers?: Record<string, () => void> };
    if (!sectionHandlers) throw new IcloudMailError("CAPABILITY_UNAVAILABLE");
    sectionHandlers.UIDNOTSTICKY = () => { connection.nonSticky = true; };
    client.on("error", error => {
      connection.failure = imapError(error);
      client.close();
    });
    client.once("close", () => {
      if (this.current === connection) this.current = undefined;
      this.logger.log({ event: "disconnect" });
    });
    this.current = connection;
    try {
      await bounded(scope, TIMEOUTS.imapConnectMs, () => client.connect(), () => client.close());
      if (!client.usable || !client.authenticated) throw transient("UNAVAILABLE");
      // WITHIN makes ImapFlow translate calendar dates to relative seconds.
      // Use the protocol's SINCE and BEFORE date keys on every connection.
      client.capabilities.delete("WITHIN");
      // The pinned search compiler tests only this flag when deciding to
      // emit CHARSET. UTF-8 is native in an active rev2 session.
      if (rev2(client)) client.enabled.add("UTF8=ACCEPT");
      this.logger.log({ event: "connect" });
      return connection;
    } catch (error) {
      client.close();
      throw connection.failure ?? imapError(error);
    }
  }

  async run<T>(options: CallOptions | undefined, kind: "read" | "write" | "filing", work: (op: Operation) => Promise<T>) {
    const budget = kind === "read" ? TIMEOUTS.readMs : kind === "filing" ? TIMEOUTS.sentFilingMs : TIMEOUTS.draftWriteMs;
    const scope = {
      signal: options?.signal ? AbortSignal.any([this.shutdown.signal, options.signal]) : this.shutdown.signal,
      until: Math.min(options?.deadlineMs ?? Infinity, Date.now() + budget),
    };
    await this.acquire(scope);
    clearTimeout(this.idle);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const open = () => this.connect(scope);
          const op = new Operation(scope, this.handles, await open(), open);
          await op.refresh();
          const result = await work(op);
          if (kind === "read") check(scope);
          this.reconnects = 0;
          this.throttleMs = TIMEOUTS.throttleBaseMs;
          return result;
        } catch (error) {
          const failure = imapError(error);
          if (failure.code === "AUTH_FAILED") this.loginRefused = true;
          if (failure.code === "RATE_LIMITED" && this.cooldown <= Date.now()) {
            this.cooldown = Date.now() + Math.max(this.throttleMs, (failure.toJSON().retry_after_seconds ?? 0) * 1000);
            this.throttleMs = Math.min(TIMEOUTS.throttleMaxMs, this.throttleMs * 2);
            this.current?.client.close();
            throw new IcloudMailError("RATE_LIMITED", {
              service: "imap", retryable: true, retry_after_seconds: Math.ceil((this.cooldown - Date.now()) / 1000),
            });
          }
          if (!["UNAVAILABLE", "TIMEOUT"].includes(failure.code)) throw failure;
          this.current?.client.close();
          this.reconnects++;
          if (kind !== "read" || attempt >= LIMITS.readRetries || scope.signal.aborted || Date.now() >= scope.until) throw failure;
          this.logger.log({ event: "retry", retry_count: attempt + 1 });
        }
      }
    } finally {
      this.lastUse = Date.now();
      const next = this.waiters[0];
      if (next) next.start();
      else {
        this.busy = false;
        if (this.current) this.idle = setTimeout(() => this.current?.client.close(), TIMEOUTS.idleDisconnectMs).unref();
      }
    }
  }

  async close() {
    this.shutdown.abort();
    clearTimeout(this.idle);
    this.handles.clear();
    const client = this.current?.client;
    if (!client) return;
    if (!this.busy && client.usable) {
      const scope = { signal: new AbortController().signal, until: Date.now() + TIMEOUTS.logoutMs };
      await bounded(scope, TIMEOUTS.logoutMs, () => client.logout(), () => client.close()).catch(() => undefined);
    }
    client.close();
  }
}

export class Operation {
  directory!: Directory;
  private refreshed = false;
  private lastSelection?: MailboxObject;

  constructor(
    private scope: Scope, readonly handles: Handles, private connection: Connection,
    private open: () => Promise<Connection>,
  ) {}

  get client() { return this.connection.client; }

  async command<T>(action: (client: ImapFlow) => Promise<T>, timeout: number = TIMEOUTS.commandMs) {
    const { client } = this;
    try {
      return await bounded(this.scope, timeout, () => action(client), () => client.close());
    } catch (error) {
      throw this.connection.failure ?? imapError(error);
    }
  }

  async refresh() {
    const list = await this.command(client => client.list());
    this.directory = new Directory(list, this.handles, this.client.namespaces);
  }

  async folder(key: FolderId | FolderRole, forMove = false) {
    try {
      return this.directory.resolve(key, forMove);
    } catch (error) {
      if (this.refreshed) throw error;
      this.refreshed = true;
      await this.refresh();
      return this.directory.resolve(key, forMove);
    }
  }

  async reconnect() {
    this.client.close();
    this.connection = await this.open();
    await this.refresh();
  }

  async select<T>(folder: FolderInfo, write: boolean, work: (selected: Selection) => Promise<T>) {
    const client = this.client;
    const reused = client.mailbox && client.mailbox.path === folder.path && client.mailbox.readOnly === !write;
    if (!reused) this.connection.nonSticky = false;
    const lock = await this.command(c => c.getMailboxLock(folder.path,
      { readOnly: !write, acquireTimeout: TIMEOUTS.lockMs }), TIMEOUTS.lockMs);
    try {
      // getMailboxLock may reuse a selection with stale UIDNEXT. Refresh the
      // generation before addressing any UID. Nonsticky UIDs stay in EXAMINE.
      if (reused && !this.connection.nonSticky && this.lastSelection !== client.mailbox) {
        await this.command(c => c.mailboxOpen(folder.path, { readOnly: !write }));
      }
      const box = client.mailbox;
      if (!box || box.path !== folder.path || box.readOnly !== !write) throw new IcloudMailError("PERMISSION_DENIED");
      if (!validUid(Number(box.uidValidity)) || !validUid(box.uidNext)) throw new IcloudMailError("STALE_ID");
      const validity = String(box.uidValidity);
      const nonSticky = this.connection.nonSticky;
      const epoch = this.handles.observe(folder.path, validity, nonSticky ? box : undefined);
      this.lastSelection = box;
      if (nonSticky && write) throw new IcloudMailError("CAPABILITY_UNAVAILABLE");
      return await work({ folder, box, validity, nonSticky, epoch });
    } finally {
      lock.release();
      // The public mailboxClose() issues expunging CLOSE. A disconnect
      // safely leaves writable selections even on servers lacking UNSELECT.
      if (write || (client.mailbox && !client.mailbox.readOnly)) client.close();
    }
  }

  async withMessage<T>(id: MessageId, write: boolean, work: (selected: Selection, uid: number) => Promise<T>) {
    const identity = this.handles.identity(id);
    const folder = await this.folder(this.handles.folder(identity.folder));
    return this.select(folder, write, selected => {
      if (this.handles.identity(id).uidvalidity !== selected.validity) throw new IcloudMailError("STALE_ID");
      return work(selected, Number(identity.uid));
    });
  }
}
