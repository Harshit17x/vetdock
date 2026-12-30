import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";

/**
 * Finds and parses the MCP server configs of the AI clients on this machine.
 * Only reads JSON/TOML files; never starts a server.
 */

export interface McpConfigLocation {
  readonly client: string;
  readonly path: string;
  readonly scope: "user" | "project";
}

export interface McpServerEntry {
  readonly name: string;
  /** Full project path for per-project servers in `~/.claude.json` (two projects can share a folder name). */
  readonly project?: string;
  readonly client: string;
  readonly configPath: string;
  readonly scope: "user" | "project";
  readonly command?: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly disabled: boolean;
  /** 1-indexed line of the server's key in the config file (best effort). */
  readonly line: number;
}

export interface ParsedConfig {
  readonly location: McpConfigLocation;
  readonly servers: readonly McpServerEntry[];
  readonly error?: string;
}

export function knownConfigLocations(home = homedir(), cwd = process.cwd(), os = platform()): McpConfigLocation[] {
  const appData = process.env["APPDATA"] ?? join(home, "AppData", "Roaming");
  const appSupport =
    os === "darwin" ? join(home, "Library", "Application Support") : os === "win32" ? appData : join(home, ".config");
  const user = (client: string, path: string): McpConfigLocation => ({ client, path, scope: "user" });
  const project = (client: string, path: string): McpConfigLocation => ({ client, path: resolve(cwd, path), scope: "project" });
  return [
    user("Claude Desktop", join(appSupport, "Claude", "claude_desktop_config.json")),
    user("Claude Code", join(home, ".claude.json")),
    user("Claude Code", join(home, ".claude", "settings.json")),
    user("Cursor", join(home, ".cursor", "mcp.json")),
    user("Windsurf", join(home, ".codeium", "windsurf", "mcp_config.json")),
    user("VS Code", join(appSupport, "Code", "User", "mcp.json")),
    user("VS Code", join(appSupport, "Code", "User", "settings.json")),
    user("VS Code Insiders", join(appSupport, "Code - Insiders", "User", "mcp.json")),
    user("Gemini CLI", join(home, ".gemini", "settings.json")),
    user("Codex", join(home, ".codex", "config.toml")),
    user("Zed", join(home, ".config", "zed", "settings.json")),
    user("Cline", join(appSupport, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json")),
    project("Claude Code (project)", ".mcp.json"),
    project("Cursor (project)", join(".cursor", "mcp.json")),
    project("VS Code (project)", join(".vscode", "mcp.json")),
    project("Gemini CLI (project)", join(".gemini", "settings.json")),
  ];
}

/** Strips // and /* *\/ comments and trailing commas (VS Code / Zed JSONC). */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringMap(value: unknown): Record<string, string> {
  const rec = asRecord(value);
  const out: Record<string, string> = {};
  if (!rec) return out;
  for (const [k, v] of Object.entries(rec)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  return out;
}

function lineOfKey(lines: readonly string[], key: string): number {
  const idx = lines.findIndex((l) => l.includes(`"${key}"`) || new RegExp(`\\bmcp_servers\\.${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(l));
  return idx === -1 ? 1 : idx + 1;
}

function toEntries(
  block: unknown,
  location: McpConfigLocation,
  lines: readonly string[],
  project = "",
): McpServerEntry[] {
  const rec = asRecord(block);
  if (!rec) return [];
  const namePrefix = project ? `${project.split(/[\\/]/).filter(Boolean).at(-1) ?? project}/` : "";
  const out: McpServerEntry[] = [];
  for (const [name, raw] of Object.entries(rec)) {
    const outer = asRecord(raw);
    if (!outer) continue;
    // Older Zed settings nest the launcher: { "command": { "path": "...", "args": [], "env": {} } }.
    const nested = asRecord(outer["command"]);
    const server: Record<string, unknown> = nested
      ? { ...outer, command: nested["path"], args: nested["args"], env: nested["env"] ?? outer["env"] }
      : outer;
    const command = typeof server["command"] === "string" ? server["command"] : undefined;
    const url =
      typeof server["url"] === "string"
        ? server["url"]
        : typeof server["serverUrl"] === "string"
          ? server["serverUrl"]
          : typeof server["httpUrl"] === "string"
            ? server["httpUrl"]
            : undefined;
    if (!command && !url) continue;
    const args = Array.isArray(server["args"]) ? server["args"].filter((a): a is string => typeof a === "string") : [];
    out.push({
      name: `${namePrefix}${name}`,
      ...(project ? { project } : {}),
      client: location.client,
      configPath: location.path,
      scope: location.scope,
      ...(command ? { command } : {}),
      args,
      env: stringMap(server["env"]),
      ...(url ? { url } : {}),
      headers: stringMap(server["headers"]),
      disabled: server["disabled"] === true || server["enabled"] === false,
      line: lineOfKey(lines, name),
    });
  }
  return out;
}

/** Minimal TOML reader for Codex `[mcp_servers.<name>]` tables (strings, string arrays, inline tables). */
export function parseCodexToml(text: string, location: McpConfigLocation): McpServerEntry[] {
  const lines = text.split(/\r?\n/);
  const servers = new Map<string, Record<string, unknown>>();
  let current: Record<string, unknown> | null = null;
  let subTable: string | null = null;
  const parseValue = (raw: string): unknown => {
    const v = raw.trim();
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) return v.slice(1, -1);
    if (v.startsWith("[")) return [...v.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
    if (v.startsWith("{")) {
      const rec: Record<string, string> = {};
      for (const m of v.matchAll(/([\w-]+|"[^"]+")\s*=\s*"([^"]*)"/g)) rec[(m[1] ?? "").replace(/"/g, "")] = m[2] ?? "";
      return rec;
    }
    return v;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      const parts = (header[1] ?? "").split(".");
      if (parts[0] === "mcp_servers" && parts[1]) {
        const name = parts[1].replace(/"/g, "");
        if (!servers.has(name)) servers.set(name, {});
        current = servers.get(name) ?? null;
        subTable = parts[2] ?? null;
        if (subTable && current) current[subTable] = current[subTable] ?? {};
      } else {
        current = null;
        subTable = null;
      }
      continue;
    }
    if (!current) continue;
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const target = subTable ? (current[subTable] as Record<string, unknown>) : current;
    target[kv[1] ?? ""] = parseValue(kv[2] ?? "");
  }
  return toEntries(Object.fromEntries(servers), location, lines);
}

export function parseConfigText(text: string, location: McpConfigLocation): McpServerEntry[] {
  if (location.path.endsWith(".toml")) return parseCodexToml(text, location);
  const lines = text.split(/\r?\n/);
  const doc = asRecord(JSON.parse(stripJsonc(text)));
  if (!doc) return [];
  const entries: McpServerEntry[] = [];
  entries.push(...toEntries(doc["mcpServers"], location, lines));
  entries.push(...toEntries(doc["servers"], location, lines)); // VS Code mcp.json
  entries.push(...toEntries(doc["context_servers"], location, lines)); // Zed
  const vscodeMcp = asRecord(doc["mcp"]);
  if (vscodeMcp) entries.push(...toEntries(vscodeMcp["servers"], location, lines));
  // ~/.claude.json keeps per-project servers under projects["/path"].mcpServers.
  const projects = asRecord(doc["projects"]);
  if (projects) {
    for (const [projectPath, value] of Object.entries(projects)) {
      const proj = asRecord(value);
      if (!proj) continue;
      entries.push(...toEntries(proj["mcpServers"], location, lines, projectPath));
    }
  }
  return entries;
}

export async function readConfig(location: McpConfigLocation): Promise<ParsedConfig | null> {
  let text: string;
  try {
    text = await readFile(location.path, "utf8");
  } catch {
    return null;
  }
  try {
    return { location, servers: parseConfigText(text, location) };
  } catch (error) {
    return { location, servers: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function discoverConfigs(extraPaths: readonly string[] = []): Promise<ParsedConfig[]> {
  // Naming a file means "audit this one", not "this one as well as everything on the machine".
  const locations: McpConfigLocation[] =
    extraPaths.length > 0
      ? extraPaths.map((p) => ({ client: "Custom", path: resolve(p), scope: "project" }))
      : knownConfigLocations();
  const explicit = new Set(extraPaths.map((p) => resolve(p)));
  const seen = new Set<string>();
  const results: ParsedConfig[] = [];
  for (const loc of locations) {
    if (seen.has(loc.path)) continue;
    seen.add(loc.path);
    const parsed = await readConfig(loc);
    if (parsed && (parsed.servers.length > 0 || parsed.error || explicit.has(loc.path))) results.push(parsed);
  }
  return results;
}

export function displayPath(path: string, home = homedir()): string {
  return path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`) ? `~${path.slice(home.length)}` : path;
}
