import { defineConfig } from "tsup";

export default defineConfig({
  entry: { run: "action/src/run.ts" },
  tsconfig: "action/tsconfig.json",
  format: ["esm"],
  platform: "node",
  target: "node20",
  outDir: "action/dist",
  clean: true,
  splitting: false,
  sourcemap: false,
  dts: false,
  noExternal: [/.*/],
  outExtension: () => ({ js: ".mjs" }),
  banner: {
    js: 'import { createRequire as __vetdockCreateRequire } from "node:module"; const require = __vetdockCreateRequire(import.meta.url);',
  },
});
