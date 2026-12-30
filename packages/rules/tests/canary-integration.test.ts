import { fileURLToPath } from "node:url";
import { runScan } from "@vetdock/core";
import { describe, expect, it } from "vitest";
import { analyzeContextRot, BUILTIN_RULES } from "../src/index.js";
import { walkWorkspace, DEFAULT_CONFIG } from "@vetdock/core";

const CANARY_DIR = fileURLToPath(new URL("../../../examples/vulnerable-vibe-app", import.meta.url));

describe("BUILTIN_RULES full canary integration against examples/vulnerable-vibe-app", () => {
  it("fires all 14 built-in rules cleanly with grade F, zero rule errors, and redacted secrets", async () => {
    expect(BUILTIN_RULES).toHaveLength(14);

    const result = await runScan({
      rootDir: CANARY_DIR,
      rules: BUILTIN_RULES,
      mode: "all",
    });

    expect(result.errors).toEqual([]);
    expect(result.passed).toBe(false);
    expect(result.grade).toBe("F");

    const firedRules = new Set(result.findings.map((f) => f.ruleId));
    expect(firedRules).toEqual(
      new Set([
        "VD-APP-001",
        "VD-APP-002",
        "VD-APP-003",
        "VD-APP-004",
        "VD-APP-005",
        "VD-APP-006",
        "VD-APP-007",
        "VD-APP-008",
        "VD-MCP-001",
        "VD-MCP-002",
        "VD-MCP-003",
        "VD-MCP-004",
        "VD-MCP-005",
        "VD-MCP-006",
      ]),
    );

    for (const finding of result.findings) {
      expect(finding.snippet).not.toContain("vetdock_test_secret_9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c");
      expect(finding.snippet).not.toContain("vetdock_test_admin_00112233445566778899aabbccddeeff");
      expect(finding.why.length).toBeGreaterThan(10);
      expect(finding.remediation.length).toBeGreaterThan(10);
    }

    const walked = await walkWorkspace(CANARY_DIR, DEFAULT_CONFIG);
    const contextRot = analyzeContextRot(walked.files);
    expect(contextRot.serverCount).toBe(1);
    expect(contextRot.totalTools).toBe(19);
    expect(contextRot.estimatedSchemaTokens).toBeGreaterThan(2500);
    expect(contextRot.status).toBe("bloated");
  });
});
