import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScanResult } from "@vetdock/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const CANARY_DIR = fileURLToPath(new URL("../../../examples/vulnerable-vibe-app", import.meta.url));

function captureCli() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
  };
}

describe("vetdock CLI integration", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scans examples/vulnerable-vibe-app and exits 1 with Grade F", async () => {
    const cap = captureCli();
    const code = await runCli(["node", "vetdock", "scan", CANARY_DIR, "--no-color"], cap.io);

    expect(code).toBe(1);
    const out = cap.stdout.join("\n");
    expect(out).toContain("SHIP GATE: BLOCKED");
    expect(out).toContain("Grade: F");
    expect(out).toContain("Context Rot: BLOATED");
    // Footer tip echoes the target actually scanned, not a hardcoded ".".
    const tipLine = out.split("\n").find((line) => line.includes("--fix-prompt")) ?? "";
    expect(tipLine).toContain("npx vetdock scan ");
    expect(tipLine).toContain(CANARY_DIR);
    expect(tipLine).not.toContain("scan . --fix-prompt");
  });

  it("outputs valid JSON, valid SARIF 2.1.0, and structured --fix-prompt Markdown on canary app", async () => {
    const sarifDir = await mkdtemp(join(tmpdir(), "vetdock-sarif-"));
    tempDirs.push(sarifDir);
    const sarifPath = join(sarifDir, "results.sarif");

    const jsonCap = captureCli();
    const jsonCode = await runCli(
      ["node", "vetdock", "scan", CANARY_DIR, "--json", "--sarif", sarifPath],
      jsonCap.io,
    );
    expect(jsonCode).toBe(1);

    const parsed = JSON.parse(jsonCap.stdout.join("\n")) as ScanResult;
    expect(parsed.grade).toBe("F");
    expect(parsed.passed).toBe(false);
    expect(new Set(parsed.findings.map((f) => f.ruleId)).size).toBe(10);

    const sarif = JSON.parse(await readFile(sarifPath, "utf8")) as {
      version: string;
      runs: Array<{ results: unknown[] }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]?.results.length).toBeGreaterThanOrEqual(10);

    const promptCap = captureCli();
    const promptCode = await runCli(
      ["node", "vetdock", "scan", CANARY_DIR, "--fix-prompt"],
      promptCap.io,
    );
    expect(promptCode).toBe(1);
    const promptText = promptCap.stdout.join("\n");
    expect(promptText).toContain("# VetDock Fix Checklist");
    expect(promptText).toContain("- [ ] **VD-APP-");
    expect(promptText).toContain("- [ ] **VD-MCP-");
  });

  it("supports inspect, rules, init, --staged, and exits 2 on invalid arguments", async () => {
    // 1. inspect on local directory defaults to mcp mode
    const inspectCap = captureCli();
    const inspectCode = await runCli(
      ["node", "vetdock", "inspect", CANARY_DIR, "--json"],
      inspectCap.io,
    );
    expect(inspectCode).toBe(1);
    const inspectResult = JSON.parse(inspectCap.stdout.join("\n")) as ScanResult;
    expect(inspectResult.mode).toBe("mcp");
    expect(inspectResult.findings.every((f) => f.ruleId.startsWith("VD-MCP-"))).toBe(true);

    // 2. rules command lists all 10 rules
    const rulesCap = captureCli();
    const rulesCode = await runCli(["node", "vetdock", "rules", "--no-color"], rulesCap.io);
    expect(rulesCode).toBe(0);
    expect(rulesCap.stdout.join("\n")).toContain("VD-APP-001");
    expect(rulesCap.stdout.join("\n")).toContain("VD-MCP-005");

    // 3. init creates .vetdockrc.json and .vetdockignore safely and is idempotent
    const initDir = await mkdtemp(join(tmpdir(), "vetdock-init-"));
    tempDirs.push(initDir);
    const initCap1 = captureCli();
    expect(await runCli(["node", "vetdock", "init", initDir], initCap1.io)).toBe(0);
    expect(initCap1.stdout.join("\n")).toContain("Created .vetdockrc.json");
    expect(initCap1.stdout.join("\n")).toContain("Created .vetdockignore");

    const initCap2 = captureCli();
    expect(await runCli(["node", "vetdock", "init", initDir], initCap2.io)).toBe(0);
    expect(initCap2.stdout.join("\n")).toContain("Skipped .vetdockrc.json");

    // 4. --staged scans only git-staged files
    execFileSync("git", ["init"], { cwd: initDir, stdio: "ignore" });
    await writeFile(join(initDir, "clean.ts"), "export const safe = 1;\n");
    await writeFile(join(initDir, "unstaged-bad.tsx"), "export const Bad = ({ x }: { x: string }) => <div dangerouslySetInnerHTML={{ __html: x }} />;\n");
    execFileSync("git", ["add", "clean.ts"], { cwd: initDir, stdio: "ignore" });

    const stagedCleanCap = captureCli();
    expect(await runCli(["node", "vetdock", "scan", initDir, "--staged", "--no-color"], stagedCleanCap.io)).toBe(0);

    execFileSync("git", ["add", "unstaged-bad.tsx"], { cwd: initDir, stdio: "ignore" });
    const stagedDirtyCap = captureCli();
    expect(await runCli(["node", "vetdock", "scan", initDir, "--staged", "--no-color"], stagedDirtyCap.io)).toBe(1);

    // 5. Invalid mode/rule/command returns exit code 2
    const errCap = captureCli();
    expect(await runCli(["node", "vetdock", "scan", initDir, "--mode", "bogus"], errCap.io)).toBe(2);
    expect(await runCli(["node", "vetdock", "scan", initDir, "--rule", "NO-SUCH-RULE"], errCap.io)).toBe(2);
    expect(await runCli(["node", "vetdock", "unknowncmd"], errCap.io)).toBe(2);
  });
});
