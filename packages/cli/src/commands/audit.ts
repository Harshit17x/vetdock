import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculateScore, runScan, SEVERITY_RANK, VERSION, type Finding, type ScanResult, type Severity } from "@vetdock/core";
import { MCP_RULES } from "@vetdock/rules";
import { checkServer, packageOf } from "../audit/checks.js";
import { discoverConfigs, displayPath, type McpServerEntry, type ParsedConfig } from "../audit/configs.js";
import { comparePins, configHash, defaultPinPath, readPins, serverKey, writePins, type PinEntry, type PinnedPackage } from "../audit/pins.js";
import { CliUsageError, parseFailOn } from "../config.js";
import { extractTarGzSafely } from "../fetchers/github.js";
import { downloadTarball, lookupNpm, lookupPypi, type RegistryLookup } from "../fetchers/registry.js";
import { formatJsonReport } from "../reporters/json.js";
import { formatTerminalReport } from "../reporters/terminal.js";
import { formatSarifReport } from "../reporters/sarif.js";
import { colors, outputWidth, truncate } from "../reporters/ui.js";
import type { CliIo } from "./scan.js";

export interface AuditCommandOptions {
  readonly config?: string | string[];
  readonly deep?: boolean;
  readonly pin?: boolean;
  readonly pins?: string;
  readonly json?: boolean;
  readonly sarif?: string;
  readonly quiet?: boolean;
  readonly verbose?: boolean;
  readonly failOn?: string;
  readonly color?: boolean;
}

export interface AuditServerReport {
  readonly server: McpServerEntry;
  readonly pkg?: PinnedPackage;
  readonly status: "ok" | "warn" | "risk";
  readonly findings: readonly Finding[];
}

export interface AuditOutcome {
  readonly result: ScanResult;
  readonly configs: readonly ParsedConfig[];
  readonly servers: readonly AuditServerReport[];
  readonly pinned: boolean;
  readonly pinPath: string;
}

const NEW_PACKAGE_DAYS = 30;

function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? (Date.now() - t) / 86_400_000 : null;
}

async function deepScanPackage(
  server: McpServerEntry,
  lookup: RegistryLookup,
  ecosystem: "npm" | "pypi",
  name: string,
): Promise<{ pkg?: PinnedPackage; findings: Finding[]; files: number }> {
  const file = displayPath(server.configPath);
  const base = { category: "mcp-supply-chain" as const, file, line: server.line, meta: { server: server.name, client: server.client } };
  if (lookup.status === "not-found") {
    return {
      findings: [
        {
          ...base,
          ruleId: "VD-MCP-006",
          title: "MCP package does not exist on the registry",
          severity: "critical",
          snippet: `${server.name}: ${name}`,
          why: `"${name}" is not on the public ${ecosystem} registry. The name may be a typo or invented by an AI assistant, and anyone could register it and have your client run their code.`,
          remediation: "Find the server's real package name in its official README and fix the config, or remove the server.",
        },
      ],
      files: 0,
    };
  }
  if (lookup.status === "error") {
    return {
      findings: [
        {
          ...base,
          ruleId: "VD-MCP-006",
          title: "Could not download MCP package for review",
          severity: "info",
          snippet: `${server.name}: ${name}`,
          why: `Registry lookup failed (${lookup.message}), so this server's source was not scanned.`,
          remediation: "Re-run `vetdock audit --deep` when online.",
        },
      ],
      files: 0,
    };
  }
  const info = lookup.pkg;
  const pkg: PinnedPackage = { ecosystem, name: info.name, version: info.version, integrity: info.integrity };
  const findings: Finding[] = [];
  const age = daysSince(info.createdAt);
  if (age !== null && age < NEW_PACKAGE_DAYS) {
    findings.push({
      ...base,
      ruleId: "VD-MCP-006",
      title: "MCP package is brand new",
      severity: "medium",
      snippet: `${server.name}: ${info.name} (first published ${Math.max(0, Math.floor(age))} days ago)`,
      why: `${info.name} first appeared on ${ecosystem} ${Math.floor(age)} days ago. New packages have no track record, and squatted or malicious packages are usually young.`,
      remediation: "Confirm the package belongs to the project you meant to install (check the repository link and publisher) before trusting it.",
    });
  }
  if (!info.tarballUrl) return { pkg, findings, files: 0 };

  const dir = await mkdtemp(join(tmpdir(), "vetdock-audit-"));
  try {
    await extractTarGzSafely(await downloadTarball(info.tarballUrl), dir, true);
    const scan = await runScan({ rootDir: dir, rules: MCP_RULES, mode: "mcp", target: `${info.name}@${info.version}` });
    for (const f of scan.findings) {
      findings.push({
        ...f,
        file: `${ecosystem}:${info.name}@${info.version}/${f.file}`,
        meta: { ...(f.meta ?? {}), server: server.name, client: server.client },
      });
    }
    return { pkg, findings, files: scan.filesScanned };
  } catch (error) {
    findings.push({
      ...base,
      ruleId: "VD-MCP-006",
      title: "Could not unpack MCP package for review",
      severity: "info",
      snippet: `${server.name}: ${info.name}@${info.version}`,
      why: `The package archive could not be inspected (${error instanceof Error ? error.message : String(error)}).`,
      remediation: "Inspect it manually with `vetdock inspect npm:<name>` or from its GitHub repository.",
    });
    return { pkg, findings, files: 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function statusOf(findings: readonly Finding[]): AuditServerReport["status"] {
  const worst = Math.max(-1, ...findings.map((f) => SEVERITY_RANK[f.severity]));
  return worst >= SEVERITY_RANK.high ? "risk" : worst >= SEVERITY_RANK.low ? "warn" : "ok";
}

export async function runAudit(options: AuditCommandOptions = {}): Promise<AuditOutcome> {
  const started = Date.now();
  const extra = options.config === undefined ? [] : Array.isArray(options.config) ? options.config : [options.config];
  const configs = await discoverConfigs(extra);
  for (const p of extra) {
    if (!configs.some((c) => c.location.path.endsWith(p.replace(/^\.\//, "")) || c.location.path === p)) {
      throw new CliUsageError(`MCP config not found or unreadable: "${p}"`);
    }
  }
  const pinPath = options.pins ?? defaultPinPath();
  const pins = await readPins(pinPath);
  const failOn: Severity = parseFailOn(options.failOn) ?? "high";

  const reports: AuditServerReport[] = [];
  const allFindings: Finding[] = [];
  let filesScanned = configs.length;
  const newPins: PinEntry[] = [];

  for (const cfg of configs) {
    if (cfg.error) {
      allFindings.push({
        ruleId: "VD-MCP-006",
        title: "MCP config could not be parsed",
        severity: "info",
        category: "mcp-supply-chain",
        file: displayPath(cfg.location.path),
        line: 1,
        snippet: cfg.error.slice(0, 120),
        why: "This file was skipped, so its servers were not checked.",
        remediation: "Fix the JSON/TOML syntax and re-run the audit.",
      });
    }
    for (const server of cfg.servers) {
      if (server.disabled) continue;
      const findings = checkServer(server);
      let pkg: PinnedPackage | undefined;
      const ref = packageOf(server);
      if (options.deep && ref) {
        const lookup = ref.ecosystem === "npm" ? await lookupNpm(ref.name, ref.spec) : await lookupPypi(ref.name, ref.pinned ? ref.spec : "");
        const deep = await deepScanPackage(server, lookup, ref.ecosystem, ref.name);
        pkg = deep.pkg;
        findings.push(...deep.findings);
        filesScanned += deep.files;
      }
      const hash = configHash(server);
      if (pins && !options.pin) findings.push(...comparePins(server, pins, { hash, ...(pkg ? { pkg } : {}) }));
      const previous = pins?.servers[serverKey(server)];
      newPins.push({
        client: server.client,
        configPath: server.configPath,
        name: server.name,
        configHash: hash,
        // Without --deep, keep the package version recorded by an earlier deep pin.
        ...(pkg ? { package: pkg } : previous?.package ? { package: previous.package } : {}),
        pinnedAt: new Date().toISOString(),
      });
      reports.push({ server, ...(pkg ? { pkg } : {}), status: statusOf(findings), findings });
      allFindings.push(...findings);
    }
  }

  if (options.pin) await writePins(newPins, pinPath);

  const sorted = [...allFindings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.file.localeCompare(b.file) || a.line - b.line,
  );
  const score = calculateScore(sorted, failOn);
  const result: ScanResult = {
    version: VERSION,
    target: extra.length > 0 ? extra.join(", ") : "MCP servers on this machine",
    mode: "mcp",
    durationMs: Date.now() - started,
    filesScanned,
    score: score.score,
    grade: score.grade,
    passed: score.passed,
    findings: sorted,
    errors: [],
  };
  return { result, configs, servers: reports, pinned: Boolean(options.pin), pinPath };
}

function inventory(outcome: AuditOutcome, useColor: boolean | undefined): string[] {
  const c = colors(useColor);
  const width = outputWidth();
  const lines: string[] = [""];
  const total = outcome.servers.length;
  lines.push(
    `  ${c.bold(c.green("▌"))} ${c.bold("VetDock audit")}  ${c.dim("·")}  ${total} MCP server${total === 1 ? "" : "s"} in ${outcome.configs.length} config file${outcome.configs.length === 1 ? "" : "s"} ${c.dim("(read only, nothing started)")}`,
  );
  if (outcome.configs.length === 0) {
    lines.push("");
    lines.push(`  No MCP configs found for Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, Gemini CLI, Codex, Zed or Cline.`);
    lines.push(c.dim(`  Point at one directly: npx vetdock audit --config path/to/mcp.json`));
    return lines;
  }
  for (const cfg of outcome.configs) {
    lines.push("");
    lines.push(`  ${c.bold(cfg.location.client)}  ${c.dim(displayPath(cfg.location.path))}`);
    for (const report of outcome.servers.filter((r) => r.server.configPath === cfg.location.path)) {
      const s = report.server;
      const mark = report.status === "risk" ? c.red("✗") : report.status === "warn" ? c.yellow("!") : c.green("✓");
      const how = s.url ?? [s.command, ...s.args].join(" ");
      const version = report.pkg ? c.dim(` @${report.pkg.version}`) : "";
      const name = s.name.length > 22 ? `${s.name.slice(0, 21)}…` : s.name.padEnd(22);
      lines.push(`    ${mark} ${c.bold(name)} ${c.dim(truncate(how, Math.max(20, width - 34)))}${version}`);
    }
    const disabled = cfg.servers.filter((s) => s.disabled).length;
    if (disabled > 0) lines.push(c.dim(`      (${disabled} disabled server${disabled === 1 ? "" : "s"} skipped)`));
    if (cfg.error) lines.push(c.yellow(`      could not parse: ${cfg.error.slice(0, 80)}`));
  }
  return lines;
}

export async function runAuditCommand(options: AuditCommandOptions, io: CliIo): Promise<number> {
  const outcome = await runAudit(options);
  const { result } = outcome;

  if (options.sarif) {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { dirname, resolve } = await import("node:path");
    const out = resolve(options.sarif);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${formatSarifReport(result, MCP_RULES)}\n`, "utf8");
  }
  if (options.json) {
    io.stdout(formatJsonReport(result));
    return result.passed ? 0 : 1;
  }
  if (options.quiet) {
    io.stdout(formatTerminalReport(result, { color: options.color, quiet: true, command: "audit" }));
    return result.passed ? 0 : 1;
  }

  const c = colors(options.color);
  const lines = inventory(outcome, options.color);
  io.stdout(lines.join("\n"));
  if (outcome.servers.length > 0) {
    io.stdout(
      formatTerminalReport(result, {
        color: options.color,
        verbose: options.verbose,
        command: "audit",
        headerless: true,
        nextSteps: [
          ...(options.deep ? [] : [{ text: "Also download and scan each server's package source (read only):", cmd: "npx vetdock audit --deep" }]),
          outcome.pinned
            ? { text: `Pinned ${outcome.servers.length} servers to ${displayPath(outcome.pinPath)}. Future audits will flag any change.` }
            : { text: "Approve the current state so later changes (rug pulls) are flagged:", cmd: "npx vetdock audit --deep --pin" },
          { text: "Check a server before you add it:", cmd: "npx vetdock inspect npm:<package> or a GitHub URL" },
        ],
      }),
    );
  }
  if (outcome.pinned) io.stderr(c.dim(`Pins written to ${displayPath(outcome.pinPath)}`));
  return result.passed ? 0 : 1;
}
