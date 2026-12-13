import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import manifest from "../../.cursor-plugin/plugin.json" with { type: "json" };
import pkg from "../../package.json" with { type: "json" };
import lock from "../../package-lock.json" with { type: "json" };
import { TOOL_NAMES } from "../../src/contracts.js";

const read = (path: string) => readFileSync(path, "utf8");

it("keeps project metadata, one skill, the CLI and documented tools in sync", () => {
  const repository = "https://github.com/antonio-mastropaolo/icloud-mail-mcp";
  expect(manifest).toMatchObject({
    name: pkg.name, version: pkg.version, license: "MIT", author: { name: pkg.author },
    homepage: repository, repository,
    logo: "assets/logo.svg",
  });
  expect(manifest).not.toHaveProperty("skills");
  expect(manifest).not.toHaveProperty("mcpServers");
  expect(readdirSync("skills")).toEqual(["icloud-mail"]);
  expect(read("LICENSE")).toContain("MIT License");
  expect(lock.packages[""].version).toBe(pkg.version);
  expect(read("CHANGELOG.md")).toContain(`## ${pkg.version}`);
  expect(read("skills/icloud-mail/SKILL.md")).toMatch(/^---\nname: icloud-mail\ndescription: .+\n---\n/);
  expect(pkg.bin["icloud-mail-mcp"]).toBe("dist/index.js");
  expect(read("dist/index.js").startsWith("#!/usr/bin/env node\n")).toBe(true);
  const table = read("README.md").split("## Tools\n")[1]!.split("\n## ")[0]!;
  for (const path of ["skills/icloud-mail/SKILL.md", "CHANGELOG.md"]) {
    const doc = read(path);
    for (const name of TOOL_NAMES) expect(doc, path).toContain("`" + name + "`");
  }
  expect([...table.matchAll(/^\| `(\w+)` \|/gm)].map(match => match[1]).sort()).toEqual([...TOOL_NAMES].sort());
});

it("packs only the reviewed plugin files and executable, without local state or contact addresses", () => {
  const cache = mkdtempSync(resolve("tests/.pack-"));
  const report = resolve(cache, "contents.json");
  const fd = openSync(report, "wx", 0o600);
  try {
    execFileSync("npm", [
      "pack", "--dry-run", "--json", "--offline", "--ignore-scripts", "--cache", cache,
    ], { stdio: ["ignore", fd, "ignore"], env: { PATH: process.env.PATH, HOME: cache } });
    const [archive] = JSON.parse(read(report)) as [{ files: { path: string; mode: number }[] }];
    expect(archive.files.map(file => file.path).sort()).toEqual([
      ".cursor-plugin/plugin.json", "LICENSE", "README.md", "SECURITY.md", "assets/logo.png",
      "assets/logo.svg", "dist/index.js", "mcp.json", "package.json", "skills/icloud-mail/SKILL.md",
    ]);
    expect(archive.files.find(file => file.path === "dist/index.js")!.mode & 0o111).toBe(0o111);
    for (const { path } of archive.files) {
      if (path.endsWith(".png")) continue;
      const text = read(path);
      const addresses = text.match(/[\w.+%-]@[\w.-]+\.[a-z]{2,}/gi) ?? [];
      expect(addresses.every(address => /@(example\.com|icloud\.example)$/i.test(address)), path).toBe(true);
      expect(/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text), path).toBe(false);
    }
  } finally {
    closeSync(fd);
    rmSync(cache, { recursive: true, force: true });
  }
});

it("binds every variable exactly once and starts Node without a shell or install", () => {
  const names = ["ICLOUD_EMAIL", "ICLOUD_APP_PASSWORD", "ICLOUD_ALLOW_SEND"];
  const schema = manifest.variables;
  expect(schema.type).toBe("object");
  expect(Object.keys(schema.properties).sort()).toEqual([...names].sort());
  expect([...schema.required].sort()).toEqual(["ICLOUD_APP_PASSWORD", "ICLOUD_EMAIL"]);
  expect(schema.properties.ICLOUD_APP_PASSWORD).toMatchObject({ type: "string", title: expect.stringContaining("secret") });
  for (const property of Object.values(schema.properties)) {
    expect(Object.keys(property).every(key =>
      ["type", "title", "description", "minLength", "enum", "default"].includes(key))).toBe(true);
  }
  expect(schema.properties.ICLOUD_APP_PASSWORD).not.toHaveProperty("default");
  expect(schema.properties.ICLOUD_ALLOW_SEND).toMatchObject({
    type: "string", enum: ["false", "true"], default: "false",
  });
  expect(JSON.parse(read("mcp.json"))).toEqual({
    mcpServers: {
      mail: {
        type: "stdio", command: "node", args: ["${CURSOR_PLUGIN_ROOT}/dist/index.js"],
        env: Object.fromEntries(names.map(name => [name, "${" + name + "}"])),
      },
    },
  });
});

it("ships a square vector logo and an opaque 1024 px PNG rendering", () => {
  const svg = read("assets/logo.svg");
  expect(svg).toContain('viewBox="0 0 1024 1024"');
  expect(svg).not.toMatch(/<script|<image|href=/i);
  const png = readFileSync("assets/logo.png");
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1024, 1024]);
  expect(png[25]).toBe(2); // PNG color type 2 is RGB without alpha.
});
