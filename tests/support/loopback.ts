import { randomInt } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { Duplex } from "node:stream";
import { vi } from "vitest";

export const host = "127.0.0.1";
export const email = "user@icloud.example";
export const password = "offline-fixture-only";
export const logger = { log() {} };
const tcp = process.env.ICM_TEST_TCP === "1";

// Socket-restricted runners can still run both protocol engines, including
// real STARTTLS, over opposite ends of a pipe. Defer reads by one turn as TCP
// would, so Nodemailer has time to queue the next expected SMTP response.
function pipe(server: net.Server, port: number, ready: () => void) {
  function endpoint(opposite: () => Duplex): Duplex {
    return new Duplex({
      read() {},
      write(data, _encoding, done) {
        setImmediate(() => { opposite().push(data); done(); });
      },
      final(done) {
        setImmediate(() => { opposite().push(null); done(); });
      },
    });
  }
  const client = endpoint(() => peer);
  const peer = endpoint(() => client);
  for (const end of [client, peer]) {
    Object.assign(end, {
      readyState: "open", remoteAddress: host, localAddress: host, remotePort: port, localPort: port,
      setTimeout: () => end, setKeepAlive: () => end, setNoDelay: () => end,
    });
  }
  setImmediate(() => {
    server.emit("connection", peer);
    ready();
  });
  return client;
}

const fixtures = new Map<number, net.Server>();

// Limit ImapFlow and Nodemailer connections to active fixtures. A missing
// override must never turn a test into a connection to a live mail service.
function guardConnections() {
  const connect = net.connect;
  return vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts, ready: () => void) => {
    const port = Number(options.port);
    const server = fixtures.get(port);
    if (options.host !== host || !server) throw new Error("Non-fixture connection");
    if (!tcp) return pipe(server, port, ready);
    if (!server.listening) throw new Error("Fixture is not listening");
    return connect(options, ready);
  }) as typeof net.connect);
}

let guard: ReturnType<typeof guardConnections> | undefined;

export async function listen(server: net.Server) {
  const sockets = new Set<Duplex>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let port: number;
  if (tcp) {
    // Explicit TCP runs must fail if binding is denied. Never silently fall
    // back to the in-memory transport and report TCP coverage.
    server.listen(0, host);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string" || address.address !== host) {
      server.close();
      throw new Error("Expected an IPv4 loopback listener");
    }
    port = address.port;
  } else {
    do { port = randomInt(49152, 65536); } while (fixtures.has(port));
  }
  fixtures.set(port, server);
  guard ??= guardConnections();
  return {
    port: String(port),
    async close() {
      fixtures.delete(port);
      if (!fixtures.size) {
        guard?.mockRestore();
        guard = undefined;
      }
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
