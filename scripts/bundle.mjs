// Builds a self-contained, unminified ESM stdio bundle at dist/index.js.
import { build } from "esbuild";
import { chmod } from "node:fs/promises";

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: false,
  sourcemap: false,
  legalComments: "eof",
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __icmCreateRequire } from 'node:module';\nconst require = __icmCreateRequire(import.meta.url);",
  },
  logLevel: "info",
});
await chmod("dist/index.js", 0o755);
