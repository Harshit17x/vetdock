import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, resolveConfig, runScan, VERSION, type Rule } from "../src/index.js";

function makeRule(overrides: Partial<Rule> & Pick<Rule, "id" | "run">): Rule {
  return {
    title: `Rule ${overrides.id}`,
    severity: "high",
    category: "secrets",
    modes: ["app"],
    fileTags: ["js-ts"],
    ...overrides,
  };
}

describe("resolveConfig", () => {
  it("merges partial config over defaults while ignoring undefined overrides", () => {
    expect(resolveConfig()).toEqual(DEFAULT_CONFIG);
    expect(resolveConfig({ failOn: undefined, ignoreRules: ["VD-APP-001"] })).toEqual({
      ...DEFAULT_CONFIG,
      ignoreRules: ["VD-APP-001"],
    });
  });

  it("validates configuration values and throws TypeError on invalid inputs", () => {
    expect(() => resolveConfig({ failOn: "bogus" as never })).toThrow(TypeError);
    expect(() => resolveConfig({ ignoreRules: ["ok", 123 as never] })).toThrow(TypeError);
    expect(() => resolveConfig({ ignorePaths: "dist" as never })).toThrow(TypeError);
    expect(() => resolveConfig({ contextRotThresholdTokens: -1 })).toThrow(TypeError);
    expect(() => resolveConfig({ contextRotThresholdTokens: Number.NaN })).toThrow(TypeError);
  });
});

describe("runScan", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "vetdock-engine-"));
    await mkdir(join(rootDir, "src"), { recursive: true });
    await writeFile(join(rootDir, "src/index.ts"), "export const x = 1;\n");
    await writeFile(join(rootDir, "mcp.json"), '{"mcpServers":{}}\n');
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("filters rules by scan mode, ignoreRules, and workspace fileTags", async () => {
    const appSpy = vi.fn<Rule["run"]>(() => []);
    const mcpSpy = vi.fn<Rule["run"]>(() => []);
    const bothSpy = vi.fn<Rule["run"]>(() => []);
    const ignoredSpy = vi.fn<Rule["run"]>(() => []);
    const sqlOnlySpy = vi.fn<Rule["run"]>(() => []);

    const rules: Rule[] = [
      makeRule({ id: "VD-APP-001", modes: ["app"], fileTags: ["js-ts"], run: appSpy }),
      makeRule({ id: "VD-MCP-001", modes: ["mcp"], fileTags: ["mcp-manifest"], run: mcpSpy }),
      makeRule({ id: "VD-ALL-001", modes: ["app", "mcp"], fileTags: ["any"], run: bothSpy }),
      makeRule({ id: "VD-APP-IGN", modes: ["app"], fileTags: ["js-ts"], run: ignoredSpy }),
      makeRule({ id: "VD-APP-SQL", modes: ["app"], fileTags: ["sql"], run: sqlOnlySpy }),
    ];

    const appResult = await runScan({
      rootDir,
      rules,
      mode: "app",
      config: { ignoreRules: ["VD-APP-IGN"] },
      target: "https://example.com/repo",
    });

    expect(appResult.version).toBe(VERSION);
    expect(appResult.target).toBe("https://example.com/repo");
    expect(appResult.mode).toBe("app");
    expect(appResult.filesScanned).toBe(2);
    expect(appSpy).toHaveBeenCalledTimes(1);
    expect(bothSpy).toHaveBeenCalledTimes(1);
    expect(mcpSpy).not.toHaveBeenCalled();
    expect(ignoredSpy).not.toHaveBeenCalled();
    expect(sqlOnlySpy).not.toHaveBeenCalled();

    appSpy.mockClear();
    mcpSpy.mockClear();
    bothSpy.mockClear();

    await runScan({ rootDir, rules, mode: "mcp" });
    expect(mcpSpy).toHaveBeenCalledTimes(1);
    expect(bothSpy).toHaveBeenCalledTimes(1);
    expect(appSpy).not.toHaveBeenCalled();

    appSpy.mockClear();
    mcpSpy.mockClear();
    bothSpy.mockClear();

    await runScan({ rootDir, rules });
    expect(appSpy).toHaveBeenCalledTimes(1);
    expect(mcpSpy).toHaveBeenCalledTimes(1);
    expect(bothSpy).toHaveBeenCalledTimes(1);
  });

  it("deduplicates by (ruleId, file, line), redacts all surfaced strings, and sorts deterministically", async () => {
    const rawSecret = "sk-proj-SYNTHETIC0000111122223333";
    const ruleA = makeRule({
      id: "VD-APP-001",
      severity: "low",
      run: () => [
        {
          ruleId: "SPOOFED-ID",
          title: `Exposed ${rawSecret}`,
          severity: "low",
          category: "secrets",
          file: ".\\src\\index.ts",
          line: 10,
          column: 5,
          snippet: `const k = "${rawSecret}";`,
          why: `Found ${rawSecret}`,
          remediation: `Rotate ${rawSecret}`,
          meta: { sample: rawSecret, count: 1, safe: true },
        },
        {
          ruleId: "VD-APP-001",
          title: "Duplicate on same rule/file/line",
          severity: "critical",
          category: "secrets",
          file: "src/index.ts",
          line: 10,
          snippet: "duplicate should be dropped",
          why: "dup",
          remediation: "dup",
        },
      ],
    });

    const ruleB = makeRule({
      id: "VD-APP-002",
      severity: "critical",
      run: () => [
        {
          ruleId: "VD-APP-002",
          title: "Critical finding on same file and line",
          severity: "critical",
          category: "secrets",
          file: "src/index.ts",
          line: 10,
          snippet: "critical()",
          why: "critical issue",
          remediation: "fix",
        },
        {
          ruleId: "VD-APP-002",
          title: "High finding in mcp.json",
          severity: "high",
          category: "mcp-supply-chain",
          file: "mcp.json",
          line: 1,
          snippet: "manifest()",
          why: "high issue",
          remediation: "fix",
        },
      ],
    });

    const result = await runScan({ rootDir, rules: [ruleA, ruleB], mode: "all" });

    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((f) => [f.severity, f.ruleId, f.file, f.line])).toEqual([
      ["critical", "VD-APP-002", "src/index.ts", 10],
      ["high", "VD-APP-002", "mcp.json", 1],
      ["low", "VD-APP-001", "src/index.ts", 10],
    ]);

    const redactedFinding = result.findings[2];
    expect(redactedFinding?.ruleId).toBe("VD-APP-001");
    expect(redactedFinding?.file).toBe("src/index.ts");
    expect(redactedFinding?.snippet).toBe('const k = "sk-p****3333";');
    expect(redactedFinding?.title).toBe("Exposed sk-p****3333");
    expect(redactedFinding?.why).toBe("Found sk-p****3333");
    expect(redactedFinding?.remediation).toBe("Rotate sk-p****3333");
    expect(redactedFinding?.meta).toEqual({ sample: "sk-p****3333", count: 1, safe: true });

    expect(result.passed).toBe(false);
    expect(result.grade).toBe("D");
    expect(result.score).toBe(61);
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it("isolates throwing, async, invalid-return, and malformed-finding rules without failing the scan", async () => {
    const secretInErr = "ghp_SYNTHETIC00001111222233334444";

    const throwingRule = makeRule({
      id: "VD-ERR-THROW",
      run: () => {
        throw new Error(`Parser exploded near ${secretInErr}`);
      },
    });

    const asyncRule = makeRule({
      id: "VD-ERR-ASYNC",
      run: (async () => []) as unknown as Rule["run"],
    });

    const nonArrayRule = makeRule({
      id: "VD-ERR-TYPE",
      run: (() => ({ bad: true })) as unknown as Rule["run"],
    });

    const malformedRule = makeRule({
      id: "VD-ERR-MALFORMED",
      severity: "medium",
      run: () => [
        {
          ruleId: "VD-ERR-MALFORMED",
          title: "Missing file",
          severity: "medium",
          category: "secrets",
          file: "",
          line: 1,
          snippet: "bad",
          why: "bad",
          remediation: "bad",
        },
        {
          ruleId: "VD-ERR-MALFORMED",
          title: "Invalid line",
          severity: "medium",
          category: "secrets",
          file: "src/index.ts",
          line: 0,
          snippet: "bad",
          why: "bad",
          remediation: "bad",
        },
        {
          ruleId: "VD-ERR-MALFORMED",
          title: "Valid finding alongside malformed ones",
          severity: "medium",
          category: "secrets",
          file: "src/index.ts",
          line: 1,
          snippet: "export const x = 1;",
          why: "kept",
          remediation: "fix",
        },
      ],
    });

    const brokenDefRule = {
      id: "VD-ERR-DEF",
      modes: ["app"],
      get fileTags() {
        throw new Error("getter exploded");
      },
      run: () => [],
    } as unknown as Rule;

    const result = await runScan({
      rootDir,
      rules: [throwingRule, asyncRule, nonArrayRule, malformedRule, brokenDefRule],
      config: { failOn: "high" },
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe("VD-ERR-MALFORMED");
    expect(result.passed).toBe(true);
    expect(result.score).toBe(95);
    expect(result.grade).toBe("A");

    expect(result.errors).toEqual([
      { ruleId: "VD-ERR-THROW", message: "Parser exploded near ghp_****4444" },
      { ruleId: "VD-ERR-ASYNC", message: "Rule returned a Promise; rules must be synchronous" },
      { ruleId: "VD-ERR-TYPE", message: "Rule did not return an array of findings" },
      { ruleId: "VD-ERR-MALFORMED", message: "Dropped 2 malformed finding(s) without a valid file and line" },
      { ruleId: "VD-ERR-DEF", message: "Invalid rule definition: getter exploded" },
    ]);
  });

  it("throws TypeError for invalid scan mode", async () => {
    await expect(runScan({ rootDir, rules: [], mode: "invalid" as never })).rejects.toThrow(TypeError);
  });
});
