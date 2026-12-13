import { execFileSync } from "node:child_process";
import type { Socket } from "node:net";
import { SMTPServer } from "smtp-server";
import { email, listen, password } from "./loopback.js";

// Generate a disposable key in memory. Trust the certificate only in the
// matching fixture client, without relaxing TLS verification for the process.
export function certificate() {
  const pem = execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", "-", "-out", "-", "-subj", "/CN=localhost", "-days", "1",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: {} });
  const boundary = pem.indexOf("-----BEGIN CERTIFICATE-----");
  if (boundary < 1) throw new Error("Could not create the loopback fixture");
  return { cert: pem.slice(boundary), key: pem.slice(0, boundary) };
}

export async function smtpFixture(options: { reject?: string; disableStarttls?: boolean; dropFinal?: boolean } = {}) {
  const { key, cert } = certificate();
  const events: string[] = [];
  const recipients: string[] = [];
  const messages: Buffer[] = [];
  const errors: string[] = [];
  const sessions = new Map<string, Socket>();
  const smtp = new SMTPServer({
    key, cert, name: "localhost", logger: false, disableReverseLookup: true,
    secure: false, allowInsecureAuth: false, authMethods: ["PLAIN", "LOGIN"],
    disabledCommands: options.disableStarttls ? ["STARTTLS"] : [],
    onConnect(_session, done) {
      events.push("CONNECT");
      done();
    },
    onSecure(socket, session, done) {
      sessions.set(session.id, socket);
      events.push("STARTTLS");
      done();
    },
    onAuth(auth, session, done) {
      events.push("AUTH");
      if (!session.secure || !["PLAIN", "LOGIN"].includes(auth.method) ||
          auth.username !== email || auth.password !== password) {
        return done(new Error("Fixture authentication refused"));
      }
      done(null, { user: email });
    },
    onMailFrom(_address, session, done) {
      events.push("MAIL");
      if (!session.secure || session.user !== email) return done(new Error("Authentication required"));
      done();
    },
    onRcptTo(address, _session, done) {
      events.push("RCPT");
      recipients.push(address.address);
      if (address.address === options.reject) {
        return done(Object.assign(new Error("Recipient rejected"), { responseCode: 550 }));
      }
      done();
    },
    onData(stream, session, done) {
      events.push("DATA");
      const parts: Buffer[] = [];
      stream.on("data", (part: Buffer) => parts.push(part));
      stream.on("end", () => {
        messages.push(Buffer.concat(parts));
        // The entire message arrived, but the sender never sees a final reply.
        if (options.dropFinal) {
          sessions.get(session.id)!.end();
          return;
        }
        done(null, "Accepted by fixture");
      });
    },
  });
  smtp.on("error", (error: NodeJS.ErrnoException) => {
    errors.push(error.code ?? "SMTP_ERROR");
  });
  return { ...await listen(smtp.server), cert, events, recipients, messages, errors };
}
