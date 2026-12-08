import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DEFAULT_CONFIG,
  SCAN_MODES,
  SEVERITIES,
  type Rule,
  type ScanMode,
  type ScannerConfig,
  type Severity,
} from "@vetdock/core";
import { BUILTIN_RULES } from "@vetdock/rules";

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export async function loadRcConfig(rootDir: string): Promise<Partial<ScannerConfig>> {
  const rcPath = resolve(rootDir, ".vetdockrc.json");
  let raw: string;
  try {
    raw = await readFile(rcPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw new CliUsageError(`Failed to read .vetdockrc.json: ${(error as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliUsageError(`Invalid JSON in .vetdockrc.json: ${(error as Error).message}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliUsageError(".vetdockrc.json must contain a JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  return {
    ...(obj["failOn"] !== undefined ? { failOn: obj["failOn"] as Severity } : {}),
    ...(obj["ignoreRules"] !== undefined ? { ignoreRules: obj["ignoreRules"] as string[] } : {}),
    ...(obj["ignorePaths"] !== undefined ? { ignorePaths: obj["ignorePaths"] as string[] } : {}),
    ...(obj["contextRotThresholdTokens"] !== undefined
      ? { contextRotThresholdTokens: obj["contextRotThresholdTokens"] as number }
      : {}),
  };
}

export function parseScanMode(raw: unknown, fallback: ScanMode = "all"): ScanMode {
  if (raw === undefined) return fallback;
  if (typeof raw === "string" && (SCAN_MODES as readonly string[]).includes(raw)) {
    return raw as ScanMode;
  }
  throw new CliUsageError(`Invalid --mode "${String(raw)}". Expected one of: ${SCAN_MODES.join(", ")}.`);
}

export function parseFailOn(raw: unknown): Severity | undefined {
  if (raw === undefined) return undefined;
  const allowed: readonly string[] = ["critical", "high", "medium", "low", "info"];
  if (typeof raw === "string" && allowed.includes(raw)) {
    return raw as Severity;
  }
  throw new CliUsageError(`Invalid --fail-on "${String(raw)}". Expected one of: ${SEVERITIES.join(", ")}.`);
}

export function selectRules(rawRuleOption: unknown): readonly Rule[] {
  if (rawRuleOption === undefined) return BUILTIN_RULES;
  const rawList = Array.isArray(rawRuleOption) ? rawRuleOption : [rawRuleOption];
  const ids = rawList
    .flatMap((entry) => String(entry).split(","))
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

  if (ids.length === 0) return BUILTIN_RULES;

  const byId = new Map(BUILTIN_RULES.map((rule) => [rule.id, rule]));
  const selected: Rule[] = [];
  for (const id of ids) {
    const rule = byId.get(id);
    if (!rule) {
      throw new CliUsageError(
        `Unknown rule ID "${id}". Available rules: ${BUILTIN_RULES.map((r) => r.id).join(", ")}.`,
      );
    }
    if (!selected.includes(rule)) selected.push(rule);
  }
  return selected;
}

export function listGitStagedFiles(rootDir: string): Set<string> {
  try {
    const output = execFileSync(
      "git",
      ["-c", "core.fsmonitor=false", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
      {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      },
    );
    return new Set(
      output
        .split("\0")
        .filter((p) => p.length > 0)
        .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")),
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliUsageError(`--staged requires a valid git repository at "${rootDir}": ${msg}`);
  }
}

export function mergeConfig(rc: Partial<ScannerConfig>, failOnOverride?: Severity): ScannerConfig {
  return {
    failOn: failOnOverride ?? rc.failOn ?? DEFAULT_CONFIG.failOn,
    ignoreRules: rc.ignoreRules ?? DEFAULT_CONFIG.ignoreRules,
    ignorePaths: rc.ignorePaths ?? DEFAULT_CONFIG.ignorePaths,
    contextRotThresholdTokens: rc.contextRotThresholdTokens ?? DEFAULT_CONFIG.contextRotThresholdTokens,
  };
}
