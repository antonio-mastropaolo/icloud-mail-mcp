// Builds a self-contained, unminified ESM stdio bundle at dist/index.js.
import { build } from "esbuild";
import { chmod, readFile } from "node:fs/promises";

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
  plugins: [{
    name: "private-bundle-metadata",
    setup(builder) {
      // Both libraries read only their version. Avoid embedding developer
      // contact details, scripts or unrelated metadata from their manifests.
      builder.onLoad({ filter: /[\\/](thread-stream|encoding-japanese)[\\/]package\.json$/ }, async ({ path }) => {
        const { version } = JSON.parse(await readFile(path, "utf8"));
        return { contents: JSON.stringify({ version }), loader: "json" };
      });
      // Keep the illustrative addresses in vendor JSDoc on example.com too.
      const examples = /[\\/](mime-node[\\/]index\.js|linkify-it[\\/]build[\\/]index\.mjs)$/;
      builder.onLoad({ filter: examples }, async ({ path }) => {
        const source = await readFile(path, "utf8");
        const contents = source.replace(/^[ \t]*\* .*@.*$/gm, line =>
          line.replace(/@[\w.-]+\.[a-z]{2,}\b/gi, "@example.com"));
        return { contents, loader: "js" };
      });
    },
  }],
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __icmCreateRequire } from 'node:module';\nconst require = __icmCreateRequire(import.meta.url);",
  },
  logLevel: "info",
});
await chmod("dist/index.js", 0o755);
