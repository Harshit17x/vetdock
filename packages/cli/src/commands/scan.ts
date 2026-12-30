import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  calculateScore,
  resolveConfig,
  runScan,
  walkWorkspace,
  type Rule,
  type RunScanOptions,
  type ScanMode,
  type ScanResult,
  type ScannerConfig,
  type Severity,
  SEVERITY_RANK,
  VERSION,
} from "@vetdock/core";
import { analyzeContextRot } from "@vetdock/rules";
import {
  CliUsageError,
  listGitStagedFiles,
  loadRcConfig,
  mergeConfig,
  parseFailOn,
  parseScanMode,
  selectRules,
} from "../config.js";
import { verifyDependencies } from "../deps/verify.js";
import { formatFixPrompt } from "../reporters/fix-prompt.js";
import { formatJsonReport } from "../reporters/json.js";
import { formatMarkdownReport } from "../reporters/markdown.js";
import { formatSarifReport } from "../reporters/sarif.js";
import { motionFor, type Motion } from "../reporters/motion.js";
import { formatTerminalReport, scoreAnimation } from "../reporters/terminal.js";
import { CHECK_NAMES } from "../reporters/ui.js";

export interface ScanCommandOptions {
  readonly mode?: string;
  readonly fixPrompt?: boolean;
  readonly json?: boolean;
  readonly sarif?: string;
  readonly markdown?: boolean;
  readonly quiet?: boolean;
  readonly verbose?: boolean;
  readonly verifyDeps?: boolean;
  readonly staged?: boolean;
  readonly failOn?: string;
  readonly rule?: string | string[];
  readonly color?: boolean;
  readonly animation?: boolean;
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Present only when a person is watching a terminal. */
  readonly motion?: Motion;
}

export interface ExecuteScanInput {
  readonly rootDir: string;
  readonly displayTarget: string;
  readonly defaultMode: ScanMode;
  readonly options: ScanCommandOptions;
  readonly io: CliIo;
  /** Third-party code under review: its own config and ignore files are not honoured. */
  readonly untrusted?: boolean;
}

async function runConfiguredScan(
  rootDir: string,
  displayTarget: string,
  mode: ScanMode,
  rules: readonly Rule[],
  config: ScannerConfig,
  staged: boolean,
  untrusted: boolean,
  onRule?: RunScanOptions["onRule"],
): Promise<ScanResult> {
  if (staged) {
    const stagedFiles = listGitStagedFiles(rootDir);
    if (stagedFiles.size === 0) {
      return {
        version: VERSION,
        target: displayTarget,
        mode,
        durationMs: 0,
        filesScanned: 0,
        score: 100,
        grade: "A",
        passed: true,
        findings: [],
        errors: [],
      };
    }

    const fullResult = await runScan({
      rootDir,
      rules,
      mode,
      config,
      target: displayTarget,
      ...(onRule ? { onRule } : {}),
    });

    const filteredFindings = fullResult.findings.filter((f) => stagedFiles.has(f.file));
    const score = calculateScore(filteredFindings, config.failOn);
    let contextRot = fullResult.contextRot;

    if (mode !== "app") {
      const walked = await walkWorkspace(rootDir, config);
      const stagedWalked = walked.files.filter((f) => stagedFiles.has(f.path));
      const report = analyzeContextRot(stagedWalked, config.contextRotThresholdTokens);
      if (report.serverCount > 0) contextRot = report;
    }

    return {
      ...fullResult,
      filesScanned: stagedFiles.size,
      findings: filteredFindings,
      score: score.score,
      grade: score.grade,
      passed: score.passed,
      ...(contextRot ? { contextRot } : {}),
    };
  }

  const result = await runScan({
    rootDir,
    rules,
    mode,
    config,
    target: displayTarget,
    untrusted,
    ...(onRule ? { onRule } : {}),
  });

  if (mode === "app") {
    return result;
  }

  const walked = await walkWorkspace(rootDir, config, { untrusted });
  const contextRot = analyzeContextRot(walked.files, config.contextRotThresholdTokens);
  return contextRot.serverCount > 0 ? { ...result, contextRot } : result;
}

export async function executeScanCommand(input: ExecuteScanInput): Promise<number> {
  const { rootDir, displayTarget, defaultMode, options, io, untrusted = false } = input;
  const mode = parseScanMode(options.mode, defaultMode);
  const failOnOverride: Severity | undefined = parseFailOn(options.failOn);
  const rules = selectRules(options.rule);

  let rcConfig: Partial<ScannerConfig>;
  try {
    rcConfig = untrusted ? {} : await loadRcConfig(rootDir);
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }

  let validatedConfig: ScannerConfig;
  try {
    validatedConfig = resolveConfig(mergeConfig(rcConfig, failOnOverride));
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }

  const motion = motionFor(io.motion, options);
  const scan = (onRule?: RunScanOptions["onRule"]): Promise<ScanResult> =>
    runConfiguredScan(rootDir, displayTarget, mode, rules, validatedConfig, Boolean(options.staged), untrusted, onRule);
  let result = await (motion
    ? motion.during("Reading files", (update) =>
        scan(async (ruleId, index, total) => {
          update(`Checking for ${CHECK_NAMES[ruleId] ?? ruleId}`, index, total);
          // Rules are synchronous: yield so the terminal can redraw between them.
          await new Promise((next) => setImmediate(next));
        }),
      )
    : scan());
  if (untrusted && result.filesScanned === 0) {
    throw new CliUsageError(`No readable source files found in "${displayTarget}", so nothing was checked.`);
  }

  if (options.verifyDeps && mode !== "mcp" && rules.some((r) => r.id === "VD-APP-006")) {
    const walked = await walkWorkspace(rootDir, validatedConfig, { untrusted });
    const staged = options.staged ? listGitStagedFiles(rootDir) : null;
    const files = staged ? walked.files.filter((f) => staged.has(f.path)) : walked.files;
    const check = await (motion
      ? motion.during("Looking up dependencies on npm and PyPI", () => verifyDependencies(files))
      : verifyDependencies(files));
    if (check.unverified.length > 0) {
      io.stderr(
        `Warning: ${check.unverified.length} dependencies could not be verified (registry lookup failed): ${check.unverified.slice(0, 5).join(", ")}${check.unverified.length > 5 ? ", …" : ""}`,
      );
    }
    const online = check.findings.filter((f) => !validatedConfig.ignoreRules.includes(f.ruleId));
    if (online.length > 0) {
      const findings = [...result.findings, ...online].sort(
        (a, b) =>
          SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.file.localeCompare(b.file) || a.line - b.line,
      );
      const score = calculateScore(findings, validatedConfig.failOn);
      result = { ...result, findings, score: score.score, grade: score.grade, passed: score.passed };
    }
  }

  if (options.sarif !== undefined) {
    if (typeof options.sarif !== "string" || options.sarif.trim().length === 0) {
      throw new CliUsageError("--sarif requires an output file path (e.g. --sarif vetdock.sarif).");
    }
    const sarifJson = formatSarifReport(result, rules);
    if (options.sarif === "-") {
      io.stdout(sarifJson);
    } else {
      const sarifPath = resolve(options.sarif);
      await mkdir(dirname(sarifPath), { recursive: true });
      await writeFile(sarifPath, `${sarifJson}\n`, "utf8");
    }
  }

  if (options.json) {
    io.stdout(formatJsonReport(result));
  } else if (options.fixPrompt) {
    io.stdout(formatFixPrompt(result));
  } else if (options.markdown) {
    io.stdout(formatMarkdownReport(result));
  } else if (options.sarif !== "-") {
    const command = defaultMode === "mcp" ? "inspect" : "scan";
    const report = formatTerminalReport(result, {
      color: options.color,
      quiet: options.quiet,
      verbose: options.verbose,
      command,
      failOn: validatedConfig.failOn,
      checkedRules: rules
        .filter((r) => !validatedConfig.ignoreRules.includes(r.id) && (mode === "all" || r.modes.includes(mode)))
        .map((r) => r.id),
    });
    if (motion) await motion.reveal(report, scoreAnimation(result, { color: options.color, command }));
    else io.stdout(report);
    if (options.sarif) {
      io.stderr(`SARIF 2.1.0 report written to ${options.sarif}`);
    }
  }

  return result.passed ? 0 : 1;
}

export async function runScanCommand(
  dir: string | undefined,
  options: ScanCommandOptions,
  io: CliIo,
): Promise<number> {
  const target = dir ?? ".";
  const rootDir = resolve(target);
  return executeScanCommand({
    rootDir,
    displayTarget: target,
    defaultMode: "all",
    options,
    io,
  });
}
