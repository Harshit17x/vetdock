import { maskSecret, shannonEntropy, type Finding, type Severity } from "@vetdock/core";
import { typosquatTarget } from "@vetdock/rules";
import { displayPath, type McpServerEntry } from "./configs.js";

/**
 * Static checks on how each MCP server is launched (VD-MCP-006). They look only
 * at the config entry: command, arguments, environment, URL and headers.
 */

export interface PackageRef {
  readonly ecosystem: "npm" | "pypi";
  readonly name: string;
  /** Exact version if the config pins one, else the spec as written ("" for latest). */
  readonly spec: string;
  readonly pinned: boolean;
}

const NPM_RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const PY_RUNNERS = new Set(["uvx", "pipx"]);

function baseCommand(command: string): string {
  return (command.split(/[\\/]/).at(-1) ?? command).replace(/\.(?:cmd|exe)$/i, "").toLowerCase();
}

function parseNpmSpec(raw: string): { name: string; spec: string } {
  const at = raw.lastIndexOf("@");
  if (at > 0) return { name: raw.slice(0, at), spec: raw.slice(at + 1) };
  return { name: raw, spec: "" };
}

/** Which registry package a server runs, if it is launched through npx / bunx / pnpm dlx / uvx / pipx run. */
export function packageOf(server: McpServerEntry): PackageRef | null {
  if (!server.command) return null;
  const cmd = baseCommand(server.command);
  let args = [...server.args];
  if ((cmd === "pnpm" || cmd === "yarn") && args[0] === "dlx") args = args.slice(1);
  else if (cmd === "pipx" && args[0] === "run") args = args.slice(1);
  else if (!NPM_RUNNERS.has(cmd) && !PY_RUNNERS.has(cmd) && cmd !== "pnpm" && cmd !== "yarn") return null;

  const ecosystem: "npm" | "pypi" = PY_RUNNERS.has(cmd) ? "pypi" : "npm";
  // Skip runner flags (`-y`, `--yes`, `--from pkg` for uvx).
  let fromPkg: string | null = null;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (a === "--from" || a === "--package" || a === "-p") {
      fromPkg = args[i + 1] ?? null;
      i += 1;
    } else if (a.startsWith("--from=") || a.startsWith("--package=")) fromPkg = a.slice(a.indexOf("=") + 1);
    else if (a.startsWith("-")) continue;
    else positional.push(a);
  }
  const raw = fromPkg ?? positional[0];
  if (!raw || raw.startsWith(".") || raw.startsWith("/")) return null;

  if (ecosystem === "npm") {
    const { name, spec } = parseNpmSpec(raw);
    return { ecosystem, name, spec, pinned: /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(spec) };
  }
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:(==|@)([^\s]+))?/.exec(raw);
  if (!m) return null;
  return { ecosystem, name: m[1] ?? raw, spec: m[3] ?? "", pinned: m[2] === "==" || /^\d+(?:\.\d+)+$/.test(m[3] ?? "") };
}

const SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PAT|AUTH|CREDENTIAL|PRIVATE)/i;
const REFERENCE_RE = /^\$\{?[\w:-]+\}?$|^\$\{(?:env|input):[^}]+\}$|^<.*>$|^your[_-]|^xxx|^changeme$|^placeholder/i;
const TOKEN_SHAPE_RE =
  /\b(?:sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20}|ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{30,})\b/;

function looksLikeSecretValue(value: string): boolean {
  const v = value.trim();
  if (v.length < 12 || REFERENCE_RE.test(v)) return false;
  if (TOKEN_SHAPE_RE.test(v)) return true;
  return shannonEntropy(v) >= 3.5 && /[A-Za-z]/.test(v) && /\d/.test(v);
}

function isLocalHost(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"].includes(url.hostname) || url.hostname.endsWith(".localhost");
}

const POPULAR_MCP_PACKAGES = [
  "@modelcontextprotocol/server-filesystem",
  "@modelcontextprotocol/server-github",
  "@modelcontextprotocol/server-memory",
  "@modelcontextprotocol/server-puppeteer",
  "@modelcontextprotocol/server-brave-search",
  "@modelcontextprotocol/server-sequential-thinking",
  "@modelcontextprotocol/server-everything",
  "@modelcontextprotocol/server-postgres",
  "@modelcontextprotocol/server-slack",
  "@playwright/mcp",
  "@upstash/context7-mcp",
  "@supabase/mcp-server-supabase",
  "@notionhq/notion-mcp-server",
  "@sentry/mcp-server",
  "@stripe/mcp",
  "firecrawl-mcp",
  "mcp-server-fetch",
  "mcp-server-git",
  "mcp-server-time",
];

function editDistance1(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else if (a[i] === b[j + 1] && a[i + 1] === b[j]) {
      i += 2;
      j += 2;
    } else {
      i += 1;
      j += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export function checkServer(server: McpServerEntry): Finding[] {
  const findings: Finding[] = [];
  const file = displayPath(server.configPath);
  const add = (severity: Severity, title: string, snippet: string, why: string, remediation: string): void => {
    findings.push({
      ruleId: "VD-MCP-006",
      title,
      severity,
      category: "mcp-supply-chain",
      file,
      line: server.line,
      snippet: `${server.name}: ${snippet}`,
      why,
      remediation,
      meta: { server: server.name, client: server.client },
    });
  };
  const commandLine = [server.command ?? "", ...server.args].join(" ").trim();

  // 1. Plaintext secrets in env, headers, args or URL.
  for (const [key, value] of [...Object.entries(server.env), ...Object.entries(server.headers)]) {
    if ((SECRET_KEY_RE.test(key) && looksLikeSecretValue(value.replace(/^Bearer\s+/i, ""))) || TOKEN_SHAPE_RE.test(value)) {
      add(
        "medium",
        "API key stored in plain text in an MCP config",
        `${key}=${maskSecret(value)}`,
        `"${key}" for server "${server.name}" is saved in plain text. Any other MCP server or script that reads this config file (a common target for poisoned tools) gets the key.`,
        "Keep the key in your OS keychain or a shell environment variable and reference it (e.g. \"${env:" + key + "}\" in VS Code, or export it before launching the client). Rotate the key if this file was ever shared or committed.",
      );
    }
  }
  for (const arg of server.args) {
    const tokenInArg = TOKEN_SHAPE_RE.exec(arg);
    if (tokenInArg) {
      add(
        "medium",
        "API key passed on the command line of an MCP server",
        maskSecret(tokenInArg[0]),
        `Server "${server.name}" receives a credential as a command-line argument, which is stored in plain text in the config and visible in the process list.`,
        "Pass credentials through environment variables instead of arguments, and rotate this key.",
      );
    }
  }

  // 2. Remote servers over plain HTTP, or keys in the URL.
  if (server.url) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(server.url);
    } catch {
      parsed = null;
    }
    if (parsed && parsed.protocol === "http:" && !isLocalHost(parsed)) {
      add(
        "high",
        "Remote MCP server over unencrypted HTTP",
        server.url,
        `Server "${server.name}" is reached over http://, so its traffic (including any tokens and the data your agent sends) can be read or changed on the network.`,
        "Use the server's https:// endpoint.",
      );
    }
    if (parsed && [...parsed.searchParams.entries()].some(([k, v]) => SECRET_KEY_RE.test(k) && v.length >= 12)) {
      add(
        "medium",
        "API key embedded in an MCP server URL",
        `${parsed.origin}${parsed.pathname}?…`,
        `The URL for "${server.name}" carries a credential in its query string, which ends up in config files, logs, and proxy histories.`,
        "Send the key in an Authorization header (or the client's secret input) instead of the URL, and rotate it.",
      );
    }
  }

  // 3. Shell launchers that download and run code.
  if (/\b(?:curl|wget|iwr|Invoke-WebRequest)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i.test(commandLine)) {
    add(
      "critical",
      "MCP server launched by piping a download into a shell",
      commandLine.slice(0, 120),
      `Server "${server.name}" runs whatever a remote URL returns at every launch, with your user's permissions.`,
      "Install the server from a registry package or a reviewed local checkout instead of curl | sh.",
    );
  }

  // 4. Docker flags that remove the container boundary.
  if (server.command && baseCommand(server.command) === "docker") {
    const joined = server.args.join(" ");
    const risky: string[] = [];
    if (/--privileged\b/.test(joined)) risky.push("--privileged");
    if (/(?:^|\s)(?:-v|--volume|--mount)[ =](?:type=bind,\s*)?(?:source=)?(?:\/|~|\$HOME|\/Users\/[^/:\s]+|\/home\/[^/:\s]+|\/var\/run\/docker\.sock)(?::|,|\s|$)/.test(joined)) {
      risky.push("mounts your home folder, the whole disk, or the Docker socket");
    }
    if (/--(?:network|net)[ =]host\b/.test(joined)) risky.push("--network host");
    if (/--pid[ =]host\b/.test(joined)) risky.push("--pid host");
    if (risky.length > 0) {
      add(
        "high",
        "Docker MCP server runs with host-level access",
        risky.join(", "),
        `Server "${server.name}" runs in Docker with ${risky.join(", ")}, which gives it the same reach as a program installed directly on your machine.`,
        "Mount only the project folder the server needs (read-only when possible) and drop --privileged / host networking.",
      );
    }
  }

  // 5. Filesystem servers given the whole home folder or disk.
  if (/server-filesystem|mcp-server-filesystem|filesystem-mcp/i.test(commandLine)) {
    const roots = server.args.filter((a) => /^(?:\/|~\/?|\$HOME\/?|\/Users\/[^/]+\/?|\/home\/[^/]+\/?|[A-Z]:\\?\\?)$/i.test(a));
    if (roots.length > 0) {
      add(
        "medium",
        "Filesystem MCP server can read your entire home folder or disk",
        roots.join(" "),
        `Server "${server.name}" is allowed into ${roots.join(", ")}, which includes SSH keys, cloud credentials and browser data. One poisoned prompt is enough to read them.`,
        "Limit it to the project folders the agent actually needs, e.g. ~/code/my-app.",
      );
    }
  }

  // 6. Package launched without a pinned version (rug-pull exposure), and lookalike names.
  const pkg = packageOf(server);
  if (pkg) {
    if (!pkg.pinned) {
      add(
        "low",
        "MCP server is not pinned to a version",
        `${pkg.name}${pkg.spec ? `@${pkg.spec}` : ""}`,
        `Every launch of "${server.name}" runs the newest published version of ${pkg.name}. If the package is hijacked or changes its tools, your agent picks it up silently.`,
        `Pin an exact version you have reviewed (e.g. ${pkg.ecosystem === "npm" ? `${pkg.name}@1.2.3` : `${pkg.name}==1.2.3`}), or run \`vetdock audit --pin\` so changes are flagged.`,
      );
    }
    const generic = typosquatTarget(pkg.ecosystem, pkg.name);
    const mcpLookalike =
      pkg.ecosystem === "npm" ? POPULAR_MCP_PACKAGES.find((p) => editDistance1(p, pkg.name.toLowerCase())) : undefined;
    const lookalike = mcpLookalike ?? generic;
    if (lookalike) {
      add(
        "high",
        "MCP package name looks like a typo of a well-known package",
        pkg.name,
        `"${pkg.name}" is one character away from "${lookalike}". Lookalike package names are a common way to slip malware into agent setups.`,
        `Check the package's publisher. If you meant "${lookalike}", fix the name in ${file}.`,
      );
    }
  }

  return findings;
}
