import { fileURLToPath } from "node:url";
import { runScan } from "@vetdock/core";
import { describe, expect, it } from "vitest";
import { APP_RULES } from "../src/index.js";

const CANARY_DIR = fileURLToPath(new URL("../../../examples/vulnerable-vibe-app", import.meta.url));

describe("APP_RULES integration against examples/vulnerable-vibe-app", () => {
  it("triggers all 8 VD-APP rules on the synthetic canary app with zero rule errors and redacted secrets", async () => {
    const result = await runScan({
      rootDir: CANARY_DIR,
      rules: APP_RULES,
      mode: "app",
    });

    expect(result.errors).toEqual([]);
    expect(result.passed).toBe(false);

    const ruleIds = new Set(result.findings.map((f) => f.ruleId));
    expect(ruleIds).toEqual(
      new Set(["VD-APP-001", "VD-APP-002", "VD-APP-003", "VD-APP-004", "VD-APP-005", "VD-APP-006", "VD-APP-007", "VD-APP-008"]),
    );

    // Mandatory redaction invariant: synthetic raw secret must never leak unmasked in snippets.
    for (const finding of result.findings) {
      expect(finding.snippet).not.toContain("vetdock_test_secret_9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c");
      expect(finding.snippet).not.toContain("vetdock_test_admin_00112233445566778899aabbccddeeff");
    }
  });
});
