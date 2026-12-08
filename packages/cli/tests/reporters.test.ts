import type { ScanResult } from "@vetdock/core";
import { BUILTIN_RULES } from "@vetdock/rules";
import { describe, expect, it } from "vitest";
import {
  formatFixPrompt,
  formatJsonReport,
  formatMarkdownReport,
  formatSarifReport,
  formatTerminalReport,
} from "../src/index.js";

const SAMPLE_RESULT: ScanResult = {
  version: "0.1.0",
  target: "examples/sample",
  mode: "all",
  durationMs: 42,
  filesScanned: 4,
  score: 63,
  grade: "D",
  passed: false,
  findings: [
    {
      ruleId: "VD-APP-001",
      title: "Exposed secret",
      severity: "critical",
      category: "secrets",
      file: ".env",
      line: 1,
      column: 1,
      snippet: "API_SECRET=synt****9999",
      why: "Secret tracked in git.",
      remediation: "Rotate and gitignore.",
    },
    {
      ruleId: "VD-MCP-005",
      title: "Context rot bloat",
      severity: "medium",
      category: "context-rot",
      file: "mcp.ts",
      line: 10,
      snippet: "server.tool(...)",
      why: "Too many verbose schemas.",
      remediation: "Split servers.",
      meta: { toolCount: 18, estimatedTokens: 3200 },
    },
  ],
  errors: [],
  contextRot: {
    serverCount: 1,
    totalTools: 18,
    estimatedSchemaTokens: 3200,
    status: "bloated",
    perServer: [{ file: "mcp.ts", toolCount: 18, estimatedTokens: 3200 }],
  },
};

describe("CLI reporters", () => {
  it("formats crisp uncolored terminal scorecard with Context Rot and --fix-prompt hint", () => {
    const text = formatTerminalReport(SAMPLE_RESULT, { color: false });
    expect(text).toContain("SHIP GATE: BLOCKED");
    expect(text).toContain("Grade: D");
    expect(text).toContain("63/100");
    expect(text).toContain("Context Rot: BLOATED (18 tools across 1 server(s), ~3200 tokens/turn)");
    expect(text).toContain("VD-APP-001");
    expect(text).toContain("npx vetdock scan examples/sample --fix-prompt");
  });

  it("echoes the actual scan target and command in the --fix-prompt footer tip", () => {
    const tip = (result: ScanResult, command?: "scan" | "inspect") =>
      formatTerminalReport(result, { color: false, ...(command ? { command } : {}) });
    expect(tip({ ...SAMPLE_RESULT, target: "." })).toContain("npx vetdock scan . --fix-prompt");
    expect(tip({ ...SAMPLE_RESULT, target: "https://github.com/acme/mcp-server" }, "inspect")).toContain(
      "npx vetdock inspect https://github.com/acme/mcp-server --fix-prompt",
    );
    expect(tip({ ...SAMPLE_RESULT, target: "my app's dir" })).toContain(
      "npx vetdock scan 'my app'\\''s dir' --fix-prompt",
    );
    expect(tip({ ...SAMPLE_RESULT, findings: [] })).not.toContain("--fix-prompt");
  });

  it("formats structured fix-prompt checklist grouped by file", () => {
    const md = formatFixPrompt(SAMPLE_RESULT);
    expect(md).toContain("# VetDock Fix Checklist");
    expect(md).toContain("## `.env`");
    expect(md).toContain("- [ ] **VD-APP-001** (CRITICAL) — Line 1:");
    expect(md).toContain("API_SECRET=synt****9999");
  });

  it("formats valid JSON and SARIF 2.1.0 outputs", () => {
    const parsedJson = JSON.parse(formatJsonReport(SAMPLE_RESULT)) as ScanResult;
    expect(parsedJson.grade).toBe("D");
    expect(parsedJson.findings).toHaveLength(2);

    const sarif = JSON.parse(formatSarifReport(SAMPLE_RESULT, BUILTIN_RULES)) as {
      version: string;
      runs: Array<{
        tool: { driver: { name: string; rules: Array<{ id: string }> } };
        results: Array<{ ruleId: string; level: string }>;
      }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]?.tool.driver.name).toBe("VetDock");
    expect(sarif.runs[0]?.tool.driver.rules.map((r) => r.id)).toEqual(["VD-APP-001", "VD-MCP-005"]);
    expect(sarif.runs[0]?.results[0]?.level).toBe("error");
    expect(sarif.runs[0]?.results[1]?.level).toBe("warning");
  });

  it("formats GitHub PR markdown report with collapsible details", () => {
    const pr = formatMarkdownReport(SAMPLE_RESULT);
    expect(pr).toContain("## VetDock Security Report — BLOCKED");
    expect(pr).toContain("<details>");
    expect(pr).toContain("<strong>[CRITICAL] VD-APP-001</strong>");
  });
});
