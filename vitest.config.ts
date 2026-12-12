import { configDefaults, defineConfig } from "vitest/config";

// Offline suites supply their own synthetic settings and loopback fixtures.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("ICLOUD_")) delete process.env[key];
}

export default defineConfig({
  envDir: false,
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, "**/dist/**", "**/tests/live/**"],
    passWithNoTests: true,
    restoreMocks: true,
    unstubEnvs: true,
  },
});
