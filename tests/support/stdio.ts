import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";

// On POSIX, libuv normally implements "pipe" with socket pairs. Some offline
// sandboxes disallow even those. Use private FIFOs there, keeping actual stdio,
// the same executable and the full request/response handshake in both cases.
const pipeError = spawnSync(process.execPath, ["--version"], { env: {} }).error;
const needsFifos = process.platform !== "win32" && pipeError && "code" in pipeError && pipeError.code === "EPERM";

export async function startStdio(settings: Record<string, string>, isolatedDir?: string) {
  // A temporary directory inside the checkout still has a node_modules
  // ancestor. Deny access to it when exercising the standalone copy.
  const args = isolatedDir
    ? ["--permission", "--allow-fs-read=" + isolatedDir, join(isolatedDir, "index.js")]
    : [resolve("dist/index.js")];
  const options = {
    env: { ICLOUD_IMAP_HOST: "127.0.0.1", ICLOUD_SMTP_HOST: "127.0.0.1", ...settings },
    cwd: isolatedDir ?? resolve("tests"),
    timeout: 8_000,
    killSignal: "SIGKILL" as const,
  };
  if (!needsFifos) {
    const child = spawn(process.execPath, args, options);
    return { child, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
  }

  const dir = mkdtempSync(resolve("tests/.stdio-"));
  const input = join(dir, "in");
  const output = join(dir, "out");
  const diagnostics = join(dir, "err");
  try {
    execFileSync("mkfifo", [input, output, diagnostics], { stdio: "ignore" });
    const stdin = createWriteStream(input);
    const reader = await open(input, "r");
    const stdout = createReadStream(output);
    const writer = await open(output, "w");
    const stderr = createReadStream(diagnostics);
    const errors = await open(diagnostics, "w");
    try {
      const child = spawn(process.execPath, args, {
        ...options, stdio: [reader.fd, writer.fd, errors.fd],
      });
      return { child, stdin, stdout, stderr };
    } finally {
      await Promise.all([reader.close(), writer.close(), errors.close()]);
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}
