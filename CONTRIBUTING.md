# Contributing

Use [private reporting](SECURITY.md) for security issues. For other changes,
describe the user-visible behavior and include a focused regression test.
Keep all examples synthetic, with addresses such as `user@icloud.example`
or `reader@example.com`. Never include mailbox captures, app passwords,
tokens, protocol dumps or SQLite files.

## Set up and verify

Use Node.js 22.13+ on the 22.x line or 24.x, npm and OpenSSL with `req -addext`
support. Install from the lockfile with lifecycle scripts disabled.

```sh
npm ci --ignore-scripts
npm run check
```

The check runs TypeScript, ESLint, the bundle build and Vitest. For focused
work, run `npm run test:unit`, `npm run test:integration` or `npm run test:contract`.
Build first with `npm run build` whenever exercising the stdio contract.
Keep `dist/index.js` in sync with source. CI rebuilds it on both Node lines
and rejects differences. Review the generated diff before submitting changes.

- Keep TypeScript strict and use the interfaces in [the architecture guide](docs/ARCHITECTURE.md).
  Validate inputs and outputs, retain the stable error codes and keep stdout
  exclusive to MCP. Avoid logging arbitrary errors or mail data.
- Run offline tests only. The default fixtures use Hoodiecrow and smtp-server over
  in-memory streams with synthetic accounts, disposable state and an ephemeral
  certificate. Run `ICM_TEST_TCP=1 npm run test:integration` for real loopback
  sockets on ephemeral IPv4 ports. An unsuccessful bind fails the TCP run.
  Never point tests at a real mailbox or disable TLS verification.
- Preserve read state, approval boundaries and durable replay protection.
  Test both success and refusal. Exercise lost acknowledgments or partial
  outcomes for changes that could duplicate a write.
- Keep direct dependencies exactly pinned. Explain each dependency change,
  review its license and update the lockfile and generated bundle together.
- For packaging changes, check the manifest, skill, variable bindings, README
  tool table and logo files together. Inspect `npm pack --dry-run --ignore-scripts`
  for accidental files. Use the checked-in SVG as the source for the 1024 px PNG.

## Maintainer release checklist

1. Review the package, lockfile, plugin, server version and changelog together.
   Verify license obligations, npm ownership, the private reporting channel,
   protected tags and the reviewed main-branch bundle.
2. Protect the `npm-release` environment and configure its `NPM_TOKEN` secret
   with publish access limited to this package. Restrict access to release
   maintainers. A matching `v*` tag in the canonical repository starts publication.
3. The release workflow checks ancestry and version, builds, tests and packs once.
   It verifies the package checksum before npm publication with provenance and
   again before attaching the archive and checksum to the GitHub release.
4. Check the published integrity and provenance. Verify private installation,
   secret handling and approval behavior in the target host separately before
   making marketplace claims. Never retarget a published tag.
