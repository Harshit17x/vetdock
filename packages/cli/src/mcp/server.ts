import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { resolveConfig, runScan, SEVERITIES, VERSION, walkWorkspace, type ScanMode, type ScanResult } from "@vetdock/core";
import { analyzeContextRot, BUILTIN_RULES } from "@vetdock/rules";
import { describeLaunch } from "../audit/checks.js";
import { AUDIT_RULES } from "../audit/rules.js";
import { runAudit } from "../commands/audit.js";
import { loadRcConfig, parseScanMode } from "../config.js";
import { checkPackage } from "../deps/verify.js";
import { resolveInspectTarget } from "../fetchers/github.js";
import { formatFixPrompt } from "../reporters/fix-prompt.js";
import { clean } from "../reporters/sanitize.js";
import { RULE_LABELS } from "../reporters/ui.js";

/**
 * `vetdock mcp`: a stdio MCP server (JSON-RPC 2.0, one message per line) so
 * coding agents can vet a project, an MCP server or a package before acting.
 * Every tool is read-only: it reads files or downloads archives as text, and
 * never installs, imports or executes what it inspects.
 */

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface ToolResult {
  readonly content: Array<{ type: "text"; text: string }>;
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

export const TOOLS = [
  {
    name: "scan_project",
    title: "Scan a project for security issues",
    description:
      "Statically scan a local project folder for shipping blockers: leaked secrets, Supabase tables without RLS, API routes with no auth (Next.js, Express, Fastify, Hono, FastAPI, Flask), wildcard CORS, injection sinks, typosquatted dependencies, open Firebase rules, unsigned Stripe webhooks, and poisoned MCP/agent files. Returns a pass/fail verdict and a fix checklist. Run it before committing or deploying.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder to scan. Defaults to the server's working directory." },
        mode: { type: "string", enum: ["all", "app", "mcp"], description: "Which rules to run. Default: all." },
      },
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
  },
  {
    name: "inspect_mcp_server",
    title: "Inspect an MCP server before installing it",
    description:
      "Download an MCP server's source as text (GitHub URL, npm:<package>[@version], or pypi:<package>) or read a local folder, and check it for hidden prompt injection, poisoned tool descriptions, credential theft, data exfiltration and tool bloat. Nothing is installed or run. Use it before adding any MCP server or agent skill.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "GitHub URL, npm:<package>, pypi:<package>, or a local folder path." },
      },
      required: ["target"],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, openWorldHint: true },
  },
  {
    name: "audit_mcp_configs",
    title: "Audit the MCP servers configured on this machine",
    description:
      "Read the MCP configs of Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, Gemini CLI, Codex, Zed and Cline (never starting a server) and report plaintext keys, unpinned packages, risky Docker or filesystem access, lookalike package names, and changes since the last pin. With deep=true, also downloads each server's package and scans its source.",
    inputSchema: {
      type: "object",
      properties: { deep: { type: "boolean", description: "Download and scan each server's package source. Default false." } },
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, openWorldHint: true },
  },
  {
    name: "check_package",
    title: "Check a package before installing it",
    description:
      "Before running npm install / pip install for a package you have not used before, check that it exists, how old it is, and whether its name is a typo of a popular package. Catches AI-hallucinated package names (slopsquatting).",
    inputSchema: {
      type: "object",
      properties: {
        ecosystem: { type: "string", enum: ["npm", "pypi"] },
        name: { type: "string", description: "Package name, e.g. express or @scope/pkg or requests." },
      },
      required: ["ecosystem", "name"],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, openWorldHint: true },
  },
  {
    name: "list_rules",
    title: "List VetDock's checks",
    description: "List every built-in VetDock rule with its ID, severity and a plain-English description.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { ...READ_ONLY, openWorldHint: false },
  },
] as const;

function summarize(result: ScanResult): Record<string, unknown> {
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, result.findings.filter((f) => f.severity === s).length]));
  return {
    target: result.target,
    passed: result.passed,
    grade: result.grade,
    score: result.score,
    filesScanned: result.filesScanned,
    counts,
    findings: result.findings.slice(0, 100).map((f) => ({
      ruleId: f.ruleId,
      severity: f.severity,
      title: f.title,
      file: f.file,
      line: f.line,
      why: f.why,
      fix: f.remediation,
    })),
    ...(result.contextRot ? { contextRot: result.contextRot } : {}),
  };
}

function resultText(result: ScanResult): string {
  const head = result.passed
    ? `VetDock: PASSED (grade ${result.grade}, ${result.score}/100) for ${result.target}. ${result.findings.length === 0 ? "No issues found." : `${result.findings.length} lower-risk issue(s) below.`}`
    : `VetDock: BLOCKED (grade ${result.grade}, ${result.score}/100) for ${result.target}. Do not ship until the critical/high items below are fixed.`;
  return result.findings.length === 0 ? head : `${head}\n\n${formatFixPrompt(result)}`;
}

async function scanDirectory(rootDir: string, target: string, mode: ScanMode, untrusted = false): Promise<ScanResult> {
  const config = resolveConfig(untrusted ? {} : await loadRcConfig(rootDir));
  const result = await runScan({ rootDir, rules: BUILTIN_RULES, mode, config, target, untrusted });
  if (result.filesScanned === 0) throw new Error(`No readable source files found in "${target}", so nothing was checked.`);
  if (mode === "app") return result;
  const walked = await walkWorkspace(rootDir, config, { untrusted });
  const rot = analyzeContextRot(walked.files, config.contextRotThresholdTokens);
  return rot.serverCount > 0 ? { ...result, contextRot: rot } : result;
}

export async function callTool(name: string, args: Record<string, unknown>, cwd = process.cwd()): Promise<ToolResult> {
  switch (name) {
    case "scan_project": {
      const path = typeof args["path"] === "string" && args["path"].trim() ? args["path"] : ".";
      const mode = parseScanMode(typeof args["mode"] === "string" ? args["mode"] : undefined, "all");
      const result = await scanDirectory(resolve(cwd, path), path, mode);
      return { content: [{ type: "text", text: resultText(result) }], structuredContent: summarize(result) };
    }
    case "inspect_mcp_server": {
      const target = typeof args["target"] === "string" ? args["target"] : "";
      if (!target) throw new Error("target is required");
      const resolved = await resolveInspectTarget(/^(?:https?:|npm:|pypi:|pip:)/i.test(target) ? target : resolve(cwd, target));
      try {
        const result = await scanDirectory(resolved.rootDir, resolved.displayTarget, "mcp", true);
        const rot = result.contextRot
          ? `\nContext load: ${result.contextRot.status.toUpperCase()} (${result.contextRot.totalTools} tools, ~${result.contextRot.estimatedSchemaTokens} tokens/turn).`
          : "";
        return { content: [{ type: "text", text: resultText(result) + rot }], structuredContent: summarize(result) };
      } finally {
        await resolved.cleanup();
      }
    }
    case "audit_mcp_configs": {
      const outcome = await runAudit({ deep: args["deep"] === true });
      const servers = outcome.servers.map((r) => ({
        name: clean(r.server.name),
        client: r.server.client,
        status: r.status,
        launch: clean(describeLaunch(r.server)),
        ...(r.pkg ? { package: `${r.pkg.name}@${r.pkg.version}` } : {}),
      }));
      const lines = [
        `Found ${servers.length} MCP server(s) in ${outcome.configs.length} config file(s).`,
        ...servers.map((s) => `- [${s.status}] ${s.name} (${s.client}): ${s.launch}`),
        "",
        resultText(outcome.result),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { ...summarize(outcome.result), servers },
      };
    }
    case "check_package": {
      const ecosystem = args["ecosystem"] === "pypi" ? "pypi" : "npm";
      const pkgName = typeof args["name"] === "string" ? args["name"].trim() : "";
      if (!pkgName) throw new Error("name is required");
      const verdict = await checkPackage(ecosystem, pkgName);
      return {
        content: [{ type: "text", text: `[${verdict.verdict.toUpperCase()}] ${verdict.summary}` }],
        structuredContent: { ...verdict },
      };
    }
    case "list_rules": {
      const rules = [...BUILTIN_RULES, ...AUDIT_RULES].map((r) => ({
        id: r.id,
        severity: r.severity,
        name: RULE_LABELS[r.id]?.name ?? r.title,
        description: RULE_LABELS[r.id]?.plain ?? r.title,
      }));
      return {
        content: [{ type: "text", text: rules.map((r) => `${r.id} [${r.severity}] ${r.name}: ${r.description}`).join("\n") }],
        structuredContent: { rules },
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function handleMessage(input: unknown): Promise<Record<string, unknown> | null> {
  if (typeof input !== "object" || input === null || Array.isArray(input) || typeof (input as JsonRpcRequest).method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const msg = input as JsonRpcRequest;
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string): Record<string, unknown> => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });

  switch (msg.method) {
    case "initialize": {
      const requested = typeof msg.params?.["protocolVersion"] === "string" ? msg.params["protocolVersion"] : "";
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "vetdock", title: "VetDock", version: VERSION },
        instructions:
          "VetDock is a local, read-only security gate. Call scan_project before committing or deploying, inspect_mcp_server before adding an MCP server or skill, check_package before installing an unfamiliar dependency, and audit_mcp_configs when asked whether the user's MCP setup is safe.",
      });
    }
    case "ping":
      return isNotification ? null : reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      if (isNotification) return null;
      const name = typeof msg.params?.["name"] === "string" ? msg.params["name"] : "";
      const args = (msg.params?.["arguments"] as Record<string, unknown> | undefined) ?? {};
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      try {
        return reply(await callTool(name, args));
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return reply({ content: [{ type: "text", text: `VetDock error: ${text}` }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function startMcpServer(): Promise<number> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const write = (payload: unknown): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  process.stderr.write(`VetDock MCP server v${VERSION} ready on stdio (read-only tools: ${TOOLS.map((t) => t.name).join(", ")})\n`);
  const pending = new Set<Promise<void>>();
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    const task = handleMessage(msg)
      .then((response) => {
        if (response) write(response);
      })
      .catch((error: unknown) => {
        write({ jsonrpc: "2.0", id: (msg as JsonRpcRequest | null)?.id ?? null, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
      });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await Promise.all(pending);
  return 0;
}
