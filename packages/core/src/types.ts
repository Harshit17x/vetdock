/**
 * @vetdock/core — public contracts.
 *
 * Everything exported here is API surface for `@vetdock/rules` and the
 * `vetdock` CLI. Treat changes as breaking: extend, don't reshape.
 *
 * Design rules:
 * - Inputs handed to rules (files, context, config) are `readonly` so one rule
 *   cannot mutate state that another rule will read later in the same scan.
 * - `Finding` and `ScanResult` hold only JSON-serializable values.
 * - Literal unions are derived from `as const` tuples so the CLI can validate
 *   untrusted input (`.vetdockrc.json`, `--fail-on`, `--mode`) at runtime
 *   against the same source of truth the type checker uses.
 */

import type { ParseResult } from "@babel/parser";

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

/** Ordered from most to least severe. */
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Numeric rank for severity comparisons: a higher rank is more severe. */
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = Object.freeze({
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
});

export const RULE_CATEGORIES = [
  "secrets",
  "auth-rls",
  "web-security",
  "mcp-supply-chain",
  "prompt-injection",
  "context-rot",
  "supply-chain",
] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

export const FILE_TAGS = [
  "env",
  "js-ts",
  "sql",
  "python",
  "skill-md",
  "mcp-manifest",
  "config",
  "any",
] as const;
export type FileTag = (typeof FILE_TAGS)[number];

export const SCAN_MODES = ["app", "mcp", "all"] as const;
export type ScanMode = (typeof SCAN_MODES)[number];

/** A rule belongs to one or both concrete modes; `"all"` is a scan-time selector only. */
export type RuleMode = Exclude<ScanMode, "all">;

export type Grade = "A" | "B" | "C" | "D" | "F";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/**
 * Babel `File` node returned by `@babel/parser` with `errorRecovery: true`.
 * `errors` lists recoverable syntax errors; a non-empty list means the tree is
 * a best-effort recovery and may be missing nodes near those positions.
 * Babel locations use 1-based lines and 0-based columns.
 */
export type JsAst = ParseResult;

export interface ScannedFile {
  /** POSIX-normalized path relative to `rootDir` (forward slashes, no leading `./`). */
  readonly path: string;
  /** File contents decoded as UTF-8. */
  readonly content: string;
  /** `content` split on `/\r?\n/`; `lines[0]` is line 1. */
  readonly lines: readonly string[];
  readonly tags: ReadonlySet<FileTag>;
  /**
   * Lazily parses JS/TS sources on first call and caches the result (including
   * `null`) for every later call. Returns `null` for non-JS/TS files and for
   * sources that cannot be parsed even with error recovery. Never throws.
   */
  readonly getAst: () => JsAst | null;
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export type FindingMeta = Readonly<Record<string, string | number | boolean>>;

export interface Finding {
  /** Stable rule identifier, e.g. `"VD-APP-001"`. */
  readonly ruleId: string;
  readonly title: string;
  readonly severity: Severity;
  readonly category: RuleCategory;
  /** POSIX path relative to the scan root (same form as `ScannedFile.path`). */
  readonly file: string;
  /** 1-indexed line number. */
  readonly line: number;
  /** 1-indexed column (SARIF convention). Babel AST columns are 0-based: add 1. */
  readonly column?: number;
  /** Source excerpt. The engine runs it through `redactSnippet()` before returning it. */
  readonly snippet: string;
  /** Why this matters, written for the developer reading the report. */
  readonly why: string;
  /** Concrete fix guidance. */
  readonly remediation: string;
  /** Extra machine-readable detail for reporters. Must not contain secret values. */
  readonly meta?: FindingMeta;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ScannerConfig {
  /** A finding at or above this severity makes the scan fail (`passed: false`). */
  readonly failOn: Severity;
  /** Exact rule IDs to skip, e.g. `["VD-APP-003"]`. */
  readonly ignoreRules: readonly string[];
  /** Extra ignore patterns in `.gitignore` syntax, relative to `rootDir`. */
  readonly ignorePaths: readonly string[];
  /** Estimated MCP tool-schema token count above which context rot is reported. */
  readonly contextRotThresholdTokens: number;
}

export const DEFAULT_CONFIG: ScannerConfig = Object.freeze({
  failOn: "high",
  ignoreRules: Object.freeze([]),
  ignorePaths: Object.freeze([]),
  contextRotThresholdTokens: 2500,
});

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

export interface RuleContext {
  /** Absolute path of the scanned workspace root. */
  readonly rootDir: string;
  /** Every scanned file. Rules filter by `file.tags` themselves. */
  readonly files: readonly ScannedFile[];
  /** POSIX relative paths from `git ls-files`; empty when `rootDir` is not a git repo. */
  readonly gitTrackedFiles: ReadonlySet<string>;
  readonly config: ScannerConfig;
}

export interface Rule {
  readonly id: string;
  readonly title: string;
  /** Default severity; individual findings may override it. */
  readonly severity: Severity;
  readonly category: RuleCategory;
  /** Scan modes that include this rule. Mode `"all"` runs every rule. */
  readonly modes: readonly RuleMode[];
  /**
   * The engine skips the rule when no scanned file carries any of these tags.
   * Every file carries `"any"`.
   */
  readonly fileTags: readonly FileTag[];
  /**
   * Pure and synchronous: reads `ctx`, returns findings. A throw is caught by
   * the engine and recorded in `ScanResult.errors`; the scan continues.
   */
  readonly run: (ctx: RuleContext) => readonly Finding[];
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type ContextRotStatus = "lean" | "moderate" | "bloated";

export interface ContextRotServerEntry {
  /** Manifest file that declares the server (POSIX relative path). */
  readonly file: string;
  readonly toolCount: number;
  readonly estimatedTokens: number;
}

export interface ContextRotReport {
  readonly serverCount: number;
  readonly totalTools: number;
  readonly estimatedSchemaTokens: number;
  readonly status: ContextRotStatus;
  readonly perServer: readonly ContextRotServerEntry[];
}

/** A rule that threw during the scan. */
export interface RuleError {
  readonly ruleId: string;
  readonly message: string;
}

export interface ScanResult {
  /** `@vetdock/core` version that produced this result. */
  readonly version: string;
  /** The scan target as given (directory path or inspected URL). */
  readonly target: string;
  readonly mode: ScanMode;
  readonly durationMs: number;
  readonly filesScanned: number;
  /** 0–100 inclusive. */
  readonly score: number;
  readonly grade: Grade;
  readonly passed: boolean;
  /** Redacted, deduplicated, sorted (severity desc, then file asc, then line asc). */
  readonly findings: readonly Finding[];
  readonly errors: readonly RuleError[];
  readonly contextRot?: ContextRotReport;
  /** Source files that were too large to read, so were NOT scanned. Absent when there are none. */
  readonly oversizedFiles?: readonly string[];
}
