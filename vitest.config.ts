import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@vetdock/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@vetdock/rules": fileURLToPath(new URL("./packages/rules/src/index.ts", import.meta.url)),
      vetdock: fileURLToPath(new URL("./packages/cli/src/index.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/tests/**/*.test.ts", "action/tests/**/*.test.ts"],
  },
});
