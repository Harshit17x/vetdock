import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  resolveConfig,
  runScan,
  SCAN_MODES,
  SEVERITIES,
  walkWorkspace,
  type ScanMode,
  type ScanResult,
  type Severity,
} from "@vetdock/core";
import { analyzeContextRot, BUILTIN_RULES } from "@vetdock/rules";
import { formatMarkdownReport, formatTerminalReport, loadRcConfig } from "vetdock";
import { upsertPullRequestComment } from "./github-comment.js";

export interface ActionInputs {
  readonly path: string;
  readonly mode: ScanMode;
  readonly failOn: Severity;
  readonly commentOnPr: boolean;
  readonly githubToken: string;
}

export function readInputEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  return env[`INPUT_${upper}`] ?? env[`INPUT_${upper.replace(/-/g, "_")}`];
}

export function parseActionInputs(env: NodeJS.ProcessEnv): ActionInputs {
  const path = (readInputEnv(env, "path") ?? ".").trim() || ".";
  const rawMode = (readInputEnv(env, "mode") ?? "all").trim();
  if (!(SCAN_MODES as readonly string[]).includes(rawMode)) {
    throw new Error(`Invalid VetDock action input "mode": "${rawMode}"`);
  }

  const rawFailOn = (readInputEnv(env, "fail-on") ?? "high").trim();
  if (!(SEVERITIES as readonly string[]).includes(rawFailOn)) {
    throw new Error(`Invalid VetDock action input "fail-on": "${rawFailOn}"`);
  }

  const rawComment = (readInputEnv(env, "comment-on-pr") ?? "true").trim().toLowerCase();
  const commentOnPr = rawComment !== "false" && rawComment !== "0" && rawComment !== "no";
  const githubToken = (readInputEnv(env, "github-token") ?? env["GITHUB_TOKEN"] ?? "").trim();

  return {
    path,
    mode: rawMode as ScanMode,
    failOn: rawFailOn as Severity,
    commentOnPr,
    githubToken,
  };
}

export async function extractPrNumber(env: NodeJS.ProcessEnv): Promise<number | null> {
  const eventPath = env["GITHUB_EVENT_PATH"];
  if (!eventPath) return null;
  try {
    const raw = await readFile(eventPath, "utf8");
    const payload = JSON.parse(raw) as {
      pull_request?: { number?: unknown };
      issue?: { number?: unknown; pull_request?: unknown };
      number?: unknown;
    };
    const prNum =
      typeof payload.pull_request?.number === "number"
        ? payload.pull_request.number
        : payload.issue?.pull_request && typeof payload.issue.number === "number"
          ? payload.issue.number
          : typeof payload.number === "number" && (env["GITHUB_EVENT_NAME"] ?? "").startsWith("pull_request")
            ? payload.number
            : null;
    return prNum !== null && Number.isInteger(prNum) && prNum > 0 ? prNum : null;
  } catch {
    return null;
  }
}

export async function writeActionOutputs(
  outputPath: string | undefined,
  result: Pick<ScanResult, "grade" | "score" | "passed">,
): Promise<void> {
  if (!outputPath) return;
  const lines = `grade=${result.grade}\nscore=${result.score}\npassed=${String(result.passed)}\n`;
  await appendFile(outputPath, lines, "utf8");
}

export async function runAction(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const inputs = parseActionInputs(env);
  const rootDir = resolve(inputs.path);
  const rcConfig = await loadRcConfig(rootDir);

  const config = resolveConfig({
    ...DEFAULT_CONFIG,
    ...rcConfig,
    failOn: readInputEnv(env, "fail-on") !== undefined ? inputs.failOn : rcConfig.failOn ?? inputs.failOn,
  });

  const baseResult = await runScan({
    rootDir,
    rules: BUILTIN_RULES,
    mode: inputs.mode,
    config,
    target: inputs.path,
  });

  let result: ScanResult = baseResult;
  if (inputs.mode !== "app") {
    const walked = await walkWorkspace(rootDir, config);
    const contextRot = analyzeContextRot(walked.files, config.contextRotThresholdTokens);
    if (contextRot.serverCount > 0) {
      result = { ...baseResult, contextRot };
    }
  }

  process.stdout.write(formatTerminalReport(result));
  await writeActionOutputs(env["GITHUB_OUTPUT"], result);

  if (inputs.commentOnPr && inputs.githubToken) {
    const repository = env["GITHUB_REPOSITORY"] ?? "";
    const prNumber = await extractPrNumber(env);
    if (repository && prNumber !== null) {
      try {
        const action = await upsertPullRequestComment({
          apiUrl: env["GITHUB_API_URL"] ?? "https://api.github.com",
          repository,
          prNumber,
          token: inputs.githubToken,
          markdownBody: formatMarkdownReport(result),
        });
        process.stdout.write(`VetDock PR comment ${action} on #${prNumber}.\n`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Warning: unable to post VetDock PR comment: ${msg}\n`);
      }
    }
  }

  return result.passed ? 0 : 1;
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  try {
    process.exitCode = await runAction(process.env);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`VetDock Action Error: ${msg}\n`);
    process.exitCode = 2;
  }
}
