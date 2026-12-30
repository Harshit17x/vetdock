import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Finding } from "@vetdock/core";
import { displayPath, type McpServerEntry } from "./configs.js";

/**
 * Tool pinning for MCP servers. `vetdock audit --pin` records how each server is
 * launched (and, with --deep, the exact package version and archive hash). Later
 * audits compare against it, so a silently edited config (MCPoison-style) or a
 * new package release (rug pull) is reported instead of picked up unseen.
 */

export interface PinnedPackage {
  readonly ecosystem: "npm" | "pypi";
  readonly name: string;
  readonly version: string;
  readonly integrity: string | null;
}

export interface PinEntry {
  readonly client: string;
  readonly configPath: string;
  readonly name: string;
  readonly configHash: string;
  readonly package?: PinnedPackage;
  readonly pinnedAt: string;
}

export interface PinFile {
  readonly version: 1;
  readonly updatedAt: string;
  readonly servers: Record<string, PinEntry>;
}

export function defaultPinPath(): string {
  return process.env["VETDOCK_PINS"] ?? join(homedir(), ".vetdock", "mcp-pins.json");
}

export function serverKey(server: McpServerEntry): string {
  return `${server.configPath}::${server.name}`;
}

/** Hash of everything that decides what runs: command, args, URL, and the env/header *names* (not secret values). */
export function configHash(server: McpServerEntry): string {
  const material = JSON.stringify({
    command: server.command ?? null,
    args: server.args,
    url: server.url ?? null,
    env: Object.keys(server.env).sort(),
    headers: Object.keys(server.headers).sort(),
  });
  return `sha256-${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
}

export async function readPins(path = defaultPinPath()): Promise<PinFile | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as PinFile;
    return parsed && parsed.version === 1 && parsed.servers ? parsed : null;
  } catch {
    return null;
  }
}

export async function writePins(entries: readonly PinEntry[], path = defaultPinPath()): Promise<void> {
  const servers: Record<string, PinEntry> = {};
  for (const e of entries) servers[`${e.configPath}::${e.name}`] = e;
  const file: PinFile = { version: 1, updatedAt: new Date().toISOString(), servers };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function pinFinding(server: McpServerEntry, severity: Finding["severity"], title: string, snippet: string, why: string): Finding {
  return {
    ruleId: "VD-MCP-007",
    title,
    severity,
    category: "mcp-supply-chain",
    file: displayPath(server.configPath),
    line: server.line,
    snippet: `${server.name}: ${snippet}`,
    why,
    remediation:
      "Review what changed (the config entry, or the package's changelog and source with `vetdock inspect npm:<package>@<version>`). If you trust it, run `vetdock audit --pin` to approve the new state.",
    meta: { server: server.name, client: server.client },
  };
}

export function comparePins(
  server: McpServerEntry,
  pins: PinFile,
  current: { hash: string; pkg?: PinnedPackage },
): Finding[] {
  const pinned = pins.servers[serverKey(server)];
  if (!pinned) {
    return [
      pinFinding(
        server,
        "low",
        "New MCP server since your last approval",
        [server.command, ...server.args].join(" ").slice(0, 100) || server.url || "",
        `"${server.name}" was added to ${server.client} after you last ran \`vetdock audit --pin\`. Make sure you (not a tool or extension) added it.`,
      ),
    ];
  }
  const findings: Finding[] = [];
  if (pinned.configHash !== current.hash) {
    findings.push(
      pinFinding(
        server,
        "high",
        "MCP server launch config changed since you approved it",
        [server.command, ...server.args].join(" ").slice(0, 100) || server.url || "",
        `How "${server.name}" is launched (command, arguments, URL, or which env vars it gets) is different from what you pinned on ${pinned.pinnedAt.slice(0, 10)}. Attackers who can write this file can swap an approved server for a malicious one.`,
      ),
    );
  }
  if (pinned.package && current.pkg && pinned.package.name === current.pkg.name) {
    if (pinned.package.version !== current.pkg.version) {
      findings.push(
        pinFinding(
          server,
          "high",
          "MCP server package updated since you approved it",
          `${current.pkg.name} ${pinned.package.version} → ${current.pkg.version}`,
          `"${server.name}" now runs ${current.pkg.name}@${current.pkg.version}, not the ${pinned.package.version} you reviewed. New versions can change tool descriptions and behavior (a "rug pull").`,
        ),
      );
    } else if (pinned.package.integrity && current.pkg.integrity && pinned.package.integrity !== current.pkg.integrity) {
      findings.push(
        pinFinding(
          server,
          "critical",
          "MCP package contents changed without a version change",
          `${current.pkg.name}@${current.pkg.version}`,
          `The archive hash for ${current.pkg.name}@${current.pkg.version} no longer matches the one you pinned. Registries do not allow republishing a version, so this points to tampering or a different registry.`,
        ),
      );
    }
  }
  return findings;
}
