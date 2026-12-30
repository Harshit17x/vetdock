import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { calculateScore, redactSnippet, runScan, SEVERITY_RANK, VERSION, type Finding, type ScanResult, type Severity } from "@vetdock/core";
import { MCP_RULES } from "@vetdock/rules";
import { checkServer, describeLaunch, packageOf, type PackageRef } from "../audit/checks.js";
import { discoverConfigs, displayPath, type McpServerEntry, type ParsedConfig } from "../audit/configs.js";
import { comparePins, configHash, defaultPinPath, readPins, serverKey, writePins, type PinEntry, type PinnedPackage } from "../audit/pins.js";
import { AUDIT_RULES } from "../audit/rules.js";
import { CliUsageError, parseFailOn } from "../config.js";
import { extractTarGzSafely } from "../fetchers/github.js";
import { downloadTarball, lookupNpm, lookupPypi, type RegistryLookup } from "../fetchers/registry.js";
import { formatJsonReport } from "../reporters/json.js";
import { motionFor } from "../reporters/motion.js";
import { formatTerminalReport, scoreAnimation } from "../reporters/terminal.js";
import { formatSarifReport } from "../reporters/sarif.js";
import { clean } from "../reporters/sanitize.js";
import { colors, outputWidth, plural, truncate, visibleLength } from "../reporters/ui.js";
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
  /** Called with the number of packages about to be downloaded and scanned. */
  readonly animation?: boolean;
  /** Called when package downloads start and after each one finishes. */
  readonly onProgress?: (packages: number, done: number) => void;
}

export interface AuditServerReport {
  readonly server: McpServerEntry;
  readonly pkg?: PinnedPackage;
  readonly status: "ok" | "warn" | "risk";
  /** The server's code was downloaded and scanned (`--deep`). */
  readonly sourceScanned: boolean;
  readonly findings: readonly Finding[];
}

export interface AuditOutcome {
  readonly result: ScanResult;
  readonly configs: readonly ParsedConfig[];
  readonly servers: readonly AuditServerReport[];
  readonly pinned: boolean;
  readonly pinPath: string;
  /** Changes since the last approval that this `--pin` run accepted. */
  readonly approvedChanges: readonly Finding[];
}

const NEW_PACKAGE_DAYS = 30;

function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? (Date.now() - t) / 86_400_000 : null;
}

interface PackageScan {
  readonly lookup: RegistryLookup;
  /** Rule findings in the package source, with registry-qualified paths. */
  readonly source: readonly Finding[];
  readonly files: number;
  readonly scanned: boolean;
  /** Why the source could not be (fully) scanned, if so. */
  readonly problem?: string;
}

/** Downloads one package and scans it as untrusted text. Never installs or runs it. */
async function scanPackage(ref: PackageRef): Promise<PackageScan> {
  const lookup = ref.ecosystem === "npm" ? await lookupNpm(ref.name, ref.spec) : await lookupPypi(ref.name, ref.spec);
  if (lookup.status !== "found") return { lookup, source: [], files: 0, scanned: false };
  const { pkg } = lookup;
  if (!pkg.tarballUrl) {
    return { lookup, source: [], files: 0, scanned: false, problem: "it publishes no source archive, only prebuilt wheels" };
  }
  const dir = await mkdtemp(join(tmpdir(), "vetdock-audit-"));
  try {
    await extractTarGzSafely(await downloadTarball(pkg.tarballUrl), dir, true);
    const scan = await runScan({ rootDir: dir, rules: MCP_RULES, mode: "mcp", target: `${pkg.name}@${pkg.version}`, untrusted: true });
    const gaps = [
      ...(scan.filesScanned === 0 ? ["it contains no readable source files"] : []),
      ...(scan.oversizedFiles ? [`these files are too large to read: ${scan.oversizedFiles.slice(0, 3).join(", ")}`] : []),
      ...(scan.errors.length > 0 ? [`${scan.errors.length} rule(s) failed`] : []),
    ];
    return {
      lookup,
      source: scan.findings.map((f) => ({ ...f, file: `${ref.ecosystem}:${pkg.name}@${pkg.version}/${f.file}` })),
      files: scan.filesScanned,
      scanned: scan.filesScanned > 0,
      ...(gaps.length > 0 ? { problem: gaps.join("; ") } : {}),
    };
  } catch (error) {
    return { lookup, source: [], files: 0, scanned: false, problem: error instanceof Error ? error.message : String(error) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Turns a package scan into findings for one server that launches it. */
function packageFindings(server: McpServerEntry, ref: PackageRef, scan: PackageScan): { pkg?: PinnedPackage; findings: Finding[] } {
  const findings: Finding[] = [];
  const add = (severity: Severity, title: string, snippet: string, why: string, remediation: string): void => {
    findings.push({
      ruleId: "VD-MCP-007",
      title,
      severity,
      category: "mcp-supply-chain",
      file: displayPath(server.configPath),
      line: server.line,
      snippet: `${server.name}: ${snippet}`,
      why,
      remediation,
      meta: { server: server.name, client: server.client },
    });
  };
  const { ecosystem, name } = ref;
  const { lookup } = scan;
  if (lookup.status === "not-found") {
    add(
      "critical",
      "MCP package does not exist on the registry",
      name,
      `"${name}" is not on the public ${ecosystem} registry. The name may be a typo or invented by an AI assistant, and anyone could register it and have your client run their code.`,
      "Find the server's real package name in its official README and fix the config, or remove the server.",
    );
    return { findings };
  }
  if (lookup.status === "error") {
    add(
      "medium",
      "MCP package could not be reviewed",
      name,
      `The registry lookup failed (${lookup.message}), so this server's code was not checked.`,
      "Check the version in the config, then re-run `vetdock audit --deep` when online.",
    );
    return { findings };
  }
  const info = lookup.pkg;
  if (info.securityHold) {
    add(
      "critical",
      "MCP package was removed from npm for security reasons",
      name,
      `npm took down "${name}" and holds the name with an empty placeholder. Earlier versions may have run malicious code on this machine.`,
      "Remove the server from this config and rotate any credentials it could reach.",
    );
  }
  const age = daysSince(info.createdAt);
  if (age !== null && age < NEW_PACKAGE_DAYS) {
    const days = Math.max(0, Math.floor(age));
    add(
      "medium",
      "MCP package is brand new",
      `${info.name} (first published ${days} days ago)`,
      `${info.name} first appeared on ${ecosystem} ${days} days ago. New packages have no track record, and squatted or malicious packages are usually young.`,
      "Confirm the package belongs to the project you meant to install (check the repository link and publisher) before trusting it.",
    );
  }
  if (scan.problem) {
    add(
      "medium",
      "MCP package could not be fully reviewed",
      `${info.name}@${info.version}`,
      `Some or all of this package's code was not checked: ${scan.problem}.`,
      `Review its source repository instead: \`vetdock inspect <github-url>\`.`,
    );
  }
  findings.push(...scan.source.map((f) => ({ ...f, meta: { ...(f.meta ?? {}), server: server.name, client: server.client } })));
  return { pkg: { ecosystem, name: info.name, version: info.version, integrity: info.integrity }, findings };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

const refKey = (ref: PackageRef): string => `${ref.ecosystem}:${ref.name}@${ref.spec}`;

/** Audit findings skip the scan engine, so credentials are masked here. */
function redactFinding(f: Finding): Finding {
  return { ...f, snippet: redactSnippet(f.snippet), why: redactSnippet(f.why), remediation: redactSnippet(f.remediation) };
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
    if (!configs.some((c) => c.location.path === resolve(p))) {
      throw new CliUsageError(`MCP config not found or unreadable: "${p}"`);
    }
  }
  const pinPath = options.pins ?? defaultPinPath();
  const pins = await readPins(pinPath);
  const failOn: Severity = parseFailOn(options.failOn) ?? "high";

  const reports: AuditServerReport[] = [];
  const allFindings: Finding[] = [];
  let filesScanned = configs.length;
  const newPins = new Map<string, PinEntry>();
  const approvedChanges: Finding[] = [];

  // Several clients often launch the same package: download and scan each one once.
  const packages = new Map<string, PackageScan>();
  if (options.deep) {
    const refs = new Map<string, PackageRef>();
    for (const server of configs.flatMap((c) => c.servers)) {
      const ref = server.disabled ? null : packageOf(server);
      if (ref) refs.set(refKey(ref), ref);
    }
    let done = 0;
    options.onProgress?.(refs.size, done);
    await mapLimit([...refs], 4, async ([key, ref]) => {
      packages.set(key, await scanPackage(ref));
      done += 1;
      options.onProgress?.(refs.size, done);
    });
    for (const scan of packages.values()) filesScanned += scan.files;
  }

  for (const cfg of configs) {
    if (cfg.error) {
      allFindings.push({
        ruleId: "VD-MCP-007",
        title: "MCP config could not be parsed",
        severity: "medium",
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
      const scan = ref ? packages.get(refKey(ref)) : undefined;
      if (ref && scan) {
        const deep = packageFindings(server, ref, scan);
        pkg = deep.pkg;
        findings.push(...deep.findings);
      }
      const hash = configHash(server);
      if (pins) {
        const changes = comparePins(server, pins, { hash, ...(pkg ? { pkg } : {}) });
        if (options.pin) approvedChanges.push(...changes);
        else findings.push(...changes);
      }
      const previous = pins?.servers[serverKey(server)]?.package;
      newPins.set(serverKey(server), {
        client: server.client,
        configPath: server.configPath,
        name: server.name,
        configHash: hash,
        // Without --deep, keep the package version recorded by an earlier deep pin.
        ...(pkg ? { package: pkg } : previous && previous.name === ref?.name ? { package: previous } : {}),
        pinnedAt: new Date().toISOString(),
      });
      reports.push({ server, ...(pkg ? { pkg } : {}), status: statusOf(findings), sourceScanned: scan?.scanned === true, findings });
      allFindings.push(...findings);
    }
  }

  if (options.pin) await writePins(newPins, new Set(configs.map((c) => c.location.path)), pins, pinPath);

  // The same package launched by two clients yields the same source findings: report them once.
  const unique = new Map(allFindings.map(redactFinding).map((f) => [`${f.ruleId}::${f.file}::${f.line}::${f.title}::${f.snippet}`, f]));
  const sorted = [...unique.values()].sort(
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
  return { result, configs, servers: reports, pinned: Boolean(options.pin), pinPath, approvedChanges };
}

function inventory(outcome: AuditOutcome, options: AuditCommandOptions): string[] {
  const c = colors(options.color);
  const width = outputWidth();
  const lines: string[] = [""];
  lines.push(
    `  ${c.bold(c.green("▌"))} ${c.bold("VetDock")} ${c.dim(`v${VERSION}`)}  ${c.dim("·")}  audit  ${c.dim("·")}  ${plural(outcome.servers.length, "MCP server")} in ${plural(outcome.configs.length, "config file")}`,
  );
  if (outcome.configs.length === 0) {
    lines.push("");
    lines.push("  No MCP configs found for Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, Gemini CLI, Codex, Zed or Cline.");
    lines.push(c.dim("  Point at one directly: npx vetdock audit --config path/to/mcp.json"));
    lines.push("");
    return lines;
  }
  const nameWidth = Math.min(24, Math.max(8, ...outcome.servers.map((r) => visibleLength(clean(r.server.name)))));
  for (const cfg of outcome.configs) {
    lines.push("");
    lines.push(`  ${c.bold(cfg.location.client)}  ${c.dim(displayPath(cfg.location.path))}`);
    for (const report of outcome.servers.filter((r) => r.server.configPath === cfg.location.path)) {
      const s = report.server;
      const mark = report.status === "risk" ? c.red("✗") : report.status === "warn" ? c.yellow("!") : c.green("✓");
      const name = truncate(clean(s.name), nameWidth).padEnd(nameWidth);
      const note = report.pkg
        ? `${report.pkg.name}@${report.pkg.version}${report.sourceScanned ? " scanned" : " not scanned"}`
        : options.deep
          ? s.url
            ? "remote, code not visible"
            : "local code, not scanned"
          : "";
      const room = Math.max(16, width - nameWidth - 10 - note.length);
      lines.push(`    ${mark} ${c.bold(name)}  ${c.dim(truncate(clean(describeLaunch(s)), room))}${note ? `  ${report.sourceScanned ? c.green(note) : c.yellow(note)}` : ""}`);
    }
    const disabled = cfg.servers.filter((s) => s.disabled).length;
    if (disabled > 0) lines.push(c.dim(`      (${plural(disabled, "disabled server")} skipped)`));
    if (cfg.error) lines.push(c.yellow(`      could not parse: ${truncate(clean(redactSnippet(cfg.error)), 80)}`));
  }
  lines.push("");
  lines.push(`  ${c.dim(`${c.green("✓")} no issues   ${c.yellow("!")} worth a look   ${c.red("✗")} fix this`)}`);
  if (outcome.pinned) {
    lines.push("");
    lines.push(`  ${c.green("✓")} Approved ${plural(outcome.servers.length, "server")}. Later audits will flag any change. ${c.dim(displayPath(outcome.pinPath))}`);
    if (outcome.approvedChanges.length > 0) {
      lines.push(c.yellow(`  ! You just accepted ${plural(outcome.approvedChanges.length, "change")} since your last approval:`));
      for (const f of outcome.approvedChanges) lines.push(`      ${truncate(clean(`${f.title}: ${redactSnippet(f.snippet)}`), width - 6)}`);
    }
  }
  return lines;
}

export async function runAuditCommand(options: AuditCommandOptions, io: CliIo): Promise<number> {
  const motion = motionFor(io.motion, options);
  const downloading = (n: number): string => `Downloading and scanning ${plural(n, "package")} (nothing is installed or run)`;
  const outcome = await (motion
    ? motion.during("Reading MCP configs", (update) =>
        runAudit({ ...options, onProgress: (n, done) => n > 0 && update(downloading(n), done, n) }),
      )
    : runAudit({
        ...options,
        onProgress: (n, done) => {
          if (n > 0 && done === 0 && !options.json && !options.quiet) io.stderr(`${downloading(n)}…`);
        },
      }));
  const { result } = outcome;

  if (options.sarif) {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const out = resolve(options.sarif);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${formatSarifReport(result, [...MCP_RULES, ...AUDIT_RULES])}\n`, "utf8");
  }
  if (options.json) {
    io.stdout(formatJsonReport(result));
    return result.passed ? 0 : 1;
  }
  if (options.quiet) {
    io.stdout(formatTerminalReport(result, { color: options.color, quiet: true, command: "audit" }));
    return result.passed ? 0 : 1;
  }

  const servers = inventory(outcome, options).join("\n");
  if (motion) await motion.reveal(servers);
  else io.stdout(servers);
  if (outcome.servers.length > 0 || result.findings.length > 0) {
    const report = formatTerminalReport(result, {
      color: options.color,
      verbose: options.verbose,
      command: "audit",
      headerless: true,
      failOn: parseFailOn(options.failOn) ?? "high",
      nextSteps: [
        ...(options.deep ? [] : [{ text: "Download and scan each server's code too:", cmd: "npx vetdock audit --deep" }]),
        ...(outcome.pinned ? [] : [{ text: "Approve these servers, so later changes (rug pulls) are flagged:", cmd: "npx vetdock audit --deep --pin" }]),
        { text: "Check a server before you add it:", cmd: "npx vetdock inspect npm:<package>" },
      ],
    });
    if (motion) await motion.reveal(report, scoreAnimation(result, { color: options.color, command: "audit" }));
    else io.stdout(report);
  }
  return result.passed ? 0 : 1;
}
