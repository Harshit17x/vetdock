import { chmod } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: { cli: "src/cli.ts" },
  format: ["esm"],
  platform: "node",
  target: "node20",
  outDir: "dist",
  clean: false,
  splitting: false,
  sourcemap: false,
  dts: false,
  noExternal: ["@vetdock/core", "@vetdock/rules"],
  external: ["@babel/parser", "tinyglobby", "ignore", "cac", "picocolors"],
  outExtension: () => ({ js: ".mjs" }),
  banner: {
    js: "#!/usr/bin/env node",
  },
  async onSuccess() {
    await chmod("dist/cli.mjs", 0o755);
  },
});
