/**
 * Scan orchestration: walk -> filter rules -> run each rule in isolation ->
 * normalize -> dedupe -> redact -> sort -> score.
 *
 * Rules are untrusted at runtime (plain JS once compiled), so the engine:
 * - catches every throw, records it in `errors`, and keeps scanning;
 * - rejects rules that return a Promise or a non-array;
 * - validates every finding, fills gaps from the rule's defaults, and drops
 *   findings with no usable file/line;
 * - stamps `ruleId` from the producing rule, so findings can't dodge `ignoreRules`;
 * - redacts every string a reporter will print, not only `snippet`.
 */

import { redactSnippet } from "./redactor.js";
import { calculateScore } from "./scorer.js";
import {
  DEFAULT_CONFIG,
  RULE_CATEGORIES,
  SCAN_MODES,
  SEVERITIES,
  SEVERITY_RANK,
  type FileTag,
  type Finding,
  type FindingMeta,
  type Rule,
  type RuleCategory,
  type RuleContext,
  type RuleError,
  type ScanMode,
  type ScanResult,
  type ScannerConfig,
  type Severity,
} from "./types.js";
import { VERSION } from "./version.js";
import { walkWorkspace } from "./walker.js";

export interface RunScanOptions {
  /** Directory to scan. */
  readonly rootDir: string;
  readonly rules: readonly Rule[];
  /** Defaults to `"all"`. */
  readonly mode?: ScanMode;
  /** Merged over `DEFAULT_CONFIG`; `undefined` values keep the default. */
  readonly config?: Partial<ScannerConfig>;
  /** Shown as `ScanResult.target`, e.g. the URL given to `inspect`. Defaults to `rootDir`. */
  readonly target?: string;
  /** Third-party code under review: its own ignore files are not honoured and build output is scanned. */
  readonly untrusted?: boolean;
  /** Called before each rule runs, for progress display. Rules wait for it. */
  readonly onRule?: (ruleId: string, index: number, total: number) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const isSeverity = (value: unknown): value is Severity =>
  typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);

const isCategory = (value: unknown): value is RuleCategory =>
  typeof value === "string" && (RULE_CATEGORIES as readonly string[]).includes(value);

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Merges `partial` over the defaults and validates it. Throws `TypeError` on invalid values. */
export function resolveConfig(partial: Partial<ScannerConfig> = {}): ScannerConfig {
  const defined = Object.fromEntries(
    Object.entries(partial).filter(([, value]) => value !== undefined),
  ) as Partial<ScannerConfig>;
  const merged = { ...DEFAULT_CONFIG, ...defined };

  if (!isSeverity(merged.failOn)) {
    throw new TypeError(`config.failOn must be one of ${SEVERITIES.join(", ")}; got ${String(merged.failOn)}`);
  }
  if (!isStringArray(merged.ignoreRules)) throw new TypeError("config.ignoreRules must be an array of strings");
  if (!isStringArray(merged.ignorePaths)) throw new TypeError("config.ignorePaths must be an array of strings");
  if (
    typeof merged.contextRotThresholdTokens !== "number" ||
    !Number.isFinite(merged.contextRotThresholdTokens) ||
    merged.contextRotThresholdTokens < 0
  ) {
    throw new TypeError("config.contextRotThresholdTokens must be a non-negative number");
  }

  return Object.freeze({
    failOn: merged.failOn,
    ignoreRules: Object.freeze([...merged.ignoreRules]),
    ignorePaths: Object.freeze([...merged.ignorePaths]),
    contextRotThresholdTokens: merged.contextRotThresholdTokens,
  });
}

// ---------------------------------------------------------------------------
// Rule execution
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  // Error messages can quote file contents (JSON.parse does), so redact them too.
  const raw = error instanceof Error ? error.message : String(error);
  return redactSnippet(raw) || "Unknown error";
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function ruleIdOf(rule: unknown): string {
  const id = (rule as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.length > 0 ? id : "<unknown-rule>";
}

function isRuleSelected(rule: Rule, mode: ScanMode, config: ScannerConfig, presentTags: ReadonlySet<FileTag>): boolean {
  if (config.ignoreRules.includes(rule.id)) return false;
  if (mode !== "all" && !rule.modes.includes(mode)) return false;
  return rule.fileTags.some((tag) => presentTags.has(tag));
}

function sanitizeMeta(meta: unknown): FindingMeta | undefined {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  const entries = Object.entries(meta)
    .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
    .map(([key, value]) => [key, typeof value === "string" ? redactSnippet(value) : value] as const);
  return entries.length > 0 ? Object.freeze(Object.fromEntries(entries)) : undefined;
}

const asString = (value: unknown, fallback: string): string => (typeof value === "string" ? value : fallback);

/** Validates one raw finding and returns a redacted copy, or `null` if it has no usable location. */
function normalizeFinding(raw: unknown, rule: Rule): Finding | null {
  if (typeof raw !== "object" || raw === null) return null;
  const f = raw as Record<string, unknown>;
  if (typeof f["file"] !== "string" || f["file"].length === 0) return null;
  const line = f["line"];
  if (typeof line !== "number" || !Number.isFinite(line) || line < 1) return null;
  const column = f["column"];
  const meta = sanitizeMeta(f["meta"]);

  return Object.freeze({
    ruleId: rule.id,
    title: redactSnippet(asString(f["title"], rule.title)),
    severity: isSeverity(f["severity"]) ? f["severity"] : rule.severity,
    category: isCategory(f["category"]) ? f["category"] : rule.category,
    file: f["file"].replace(/\\/g, "/").replace(/^\.\//, ""),
    line: Math.floor(line),
    ...(typeof column === "number" && Number.isFinite(column) && column >= 1 ? { column: Math.floor(column) } : {}),
    snippet: redactSnippet(asString(f["snippet"], "")),
    why: redactSnippet(asString(f["why"], "")),
    remediation: redactSnippet(asString(f["remediation"], "")),
    ...(meta ? { meta } : {}),
  });
}

/** Runs one rule in isolation. Never throws. */
function runRule(rule: Rule, ctx: RuleContext, errors: RuleError[]): Finding[] {
  let output: unknown;
  try {
    output = rule.run(ctx);
  } catch (error) {
    errors.push({ ruleId: rule.id, message: errorMessage(error) });
    return [];
  }
  if (isPromiseLike(output)) {
    // Swallow the eventual rejection so an async rule can't crash the process.
    Promise.resolve(output).catch(() => undefined);
    errors.push({ ruleId: rule.id, message: "Rule returned a Promise; rules must be synchronous" });
    return [];
  }
  if (!Array.isArray(output)) {
    errors.push({ ruleId: rule.id, message: "Rule did not return an array of findings" });
    return [];
  }
  const findings: Finding[] = [];
  let dropped = 0;
  for (const raw of output) {
    const finding = normalizeFinding(raw, rule);
    if (finding) findings.push(finding);
    else dropped++;
  }
  if (dropped > 0) {
    errors.push({ ruleId: rule.id, message: `Dropped ${dropped} malformed finding(s) without a valid file and line` });
  }
  return findings;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Severity desc, then file, line, column, ruleId asc. Locale-independent. */
function compareFindings(a: Finding, b: Finding): number {
  return (
    SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
    compareText(a.file, b.file) ||
    a.line - b.line ||
    (a.column ?? 0) - (b.column ?? 0) ||
    compareText(a.ruleId, b.ruleId)
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Scans `rootDir` with `rules` and returns a deterministic, JSON-serializable
 * result. Throws only for caller errors: invalid mode or config, or a
 * `rootDir` that is not a directory. Rule failures land in `result.errors`.
 */
export async function runScan(options: RunScanOptions): Promise<ScanResult> {
  const started = performance.now();
  const mode = options.mode ?? "all";
  if (!(SCAN_MODES as readonly string[]).includes(mode)) {
    throw new TypeError(`mode must be one of ${SCAN_MODES.join(", ")}; got ${String(mode)}`);
  }
  const config = resolveConfig(options.config);
  const { files, gitTrackedFiles, oversizedFiles } = await walkWorkspace(options.rootDir, config, {
    untrusted: options.untrusted === true,
  });

  const presentTags = new Set<FileTag>();
  for (const file of files) for (const tag of file.tags) presentTags.add(tag);

  const ctx: RuleContext = Object.freeze({
    rootDir: options.rootDir,
    files: Object.freeze([...files]),
    gitTrackedFiles,
    config,
  });

  const errors: RuleError[] = [];
  const seen = new Set<string>();
  const findings: Finding[] = [];

  for (const [index, rule] of options.rules.entries()) {
    let selected: boolean;
    try {
      selected = isRuleSelected(rule, mode, config, presentTags);
    } catch (error) {
      errors.push({ ruleId: ruleIdOf(rule), message: `Invalid rule definition: ${errorMessage(error)}` });
      continue;
    }
    if (!selected) continue;
    await options.onRule?.(rule.id, index, options.rules.length);

    for (const finding of runRule(rule, ctx, errors)) {
      const key = `${finding.ruleId}::${finding.file}::${finding.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }

  findings.sort(compareFindings);
  const { score, grade, passed } = calculateScore(findings, config.failOn);

  return {
    version: VERSION,
    target: options.target ?? options.rootDir,
    mode,
    durationMs: Math.round(performance.now() - started),
    filesScanned: files.length,
    score,
    grade,
    passed,
    findings,
    errors,
    ...(oversizedFiles.length > 0 ? { oversizedFiles } : {}),
  };
}
