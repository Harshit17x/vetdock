import { maskSecret, REDACTION_MASK, redactSnippet, shannonEntropy, type Finding, type Severity } from "@vetdock/core";
import { typosquatTarget } from "@vetdock/rules";
import { displayPath, type McpServerEntry } from "./configs.js";

/**
 * Static checks on how each MCP server is launched (VD-MCP-007). They look only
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
/** Runner flags that take a value, so the value is not mistaken for the package name. */
const NPM_VALUE_FLAGS = new Set(["--cache", "--prefix", "--node-options", "--userconfig", "--loglevel", "-w", "--workspace"]);
const PY_VALUE_FLAGS = new Set([
  "-p", "--python", "-w", "--with", "--with-editable", "--with-requirements", "-c", "--constraints", "--overrides",
  "--cache-dir", "--directory", "--project", "--config-file", "--env-file", "--refresh-package", "--color", "--pip-args",
]);
/** The package comes from somewhere other than npmjs.org / pypi.org, so a public lookup would check the wrong thing. */
const REGISTRY_FLAG_RE = /^(?:--registry|-i|--index|--index-url|--default-index|--extra-index-url|-f|--find-links)(?:=|$)/;

function baseCommand(command: string): string {
  return (command.split(/[\\/]/).at(-1) ?? command).replace(/\.(?:cmd|exe|bat)$/i, "").toLowerCase();
}

/** Sees through wrappers: `cmd /c npx …`, `env A=b npx …`, `sh -c "npx …"`. */
function unwrap(command: string, args: readonly string[]): { cmd: string; args: string[] } {
  let cmd = baseCommand(command);
  let rest = [...args];
  for (let depth = 0; depth < 3; depth += 1) {
    if (cmd === "cmd" && /^\/[ck]$/i.test(rest[0] ?? "")) rest = rest.slice(1);
    else if (cmd === "env") rest = rest.slice(Math.max(0, rest.findIndex((a) => !a.includes("=") && !a.startsWith("-"))));
    else if (/^(?:ba|z|da)?sh$/.test(cmd) && /^-l?c$/.test(rest[0] ?? "") && !/[|&;<>$`()]/.test(rest[1] ?? "")) {
      rest = (rest[1] ?? "").replace(/^\s*exec\s+/, "").split(/\s+/).filter(Boolean);
    } else break;
    cmd = baseCommand(rest[0] ?? "");
    rest = rest.slice(1);
  }
  return { cmd, args: rest };
}

function parseNpmSpec(raw: string): { name: string; spec: string } {
  const at = raw.indexOf("@", 1);
  if (at === -1) return { name: raw, spec: "" };
  const spec = raw.slice(at + 1);
  // `alias@npm:real@1.0.0` runs `real`.
  return spec.startsWith("npm:") ? parseNpmSpec(spec.slice(4)) : { name: raw.slice(0, at), spec };
}

interface Launch {
  readonly ecosystem: "npm" | "pypi";
  readonly raw: string;
  readonly customRegistry: boolean;
}

/** The package argument of an npx / bunx / pnpm dlx / uvx / pipx run launch, as written. */
function launchOf(server: McpServerEntry): Launch | null {
  if (!server.command) return null;
  const unwrapped = unwrap(server.command, server.args);
  const { cmd } = unwrapped;
  let { args } = unwrapped;
  if ((cmd === "pnpm" || cmd === "yarn") && args[0] === "dlx") args = args.slice(1);
  else if (cmd === "npm" && (args[0] === "exec" || args[0] === "x")) args = args.slice(1);
  else if (cmd === "bun" && args[0] === "x") args = args.slice(1);
  else if (cmd === "uv" && args[0] === "tool" && args[1] === "run") args = args.slice(2);
  else if (cmd === "pipx" && args[0] === "run") args = args.slice(1);
  else if (cmd === "pipx" || (!NPM_RUNNERS.has(cmd) && !PY_RUNNERS.has(cmd))) return null;

  const python = PY_RUNNERS.has(cmd) || cmd === "uv";
  const packageFlags = python ? ["--from", "--spec"] : ["--package", "-p"];
  const valueFlags = python ? PY_VALUE_FLAGS : NPM_VALUE_FLAGS;
  let fromFlag: string | null = null;
  let positional: string | null = null;
  let customRegistry = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (a === "--") continue;
    const eq = a.indexOf("=");
    const flag = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (packageFlags.includes(flag)) {
      fromFlag ??= flag === a ? (args[i + 1] ?? null) : a.slice(eq + 1);
      if (flag === a) i += 1;
    } else if (REGISTRY_FLAG_RE.test(a)) {
      customRegistry = !/registry\.npmjs\.org|pypi\.org/.test(flag === a ? (args[i + 1] ?? "") : a);
      if (flag === a) i += 1;
    } else if (valueFlags.has(a)) i += 1;
    else if (a.startsWith("-")) continue;
    else {
      // Everything after the package name belongs to the server, not the runner.
      positional = a;
      break;
    }
  }
  const raw = fromFlag ?? positional;
  return raw ? { ecosystem: python ? "pypi" : "npm", raw, customRegistry } : null;
}

const REMOTE_SOURCE_RE = /^(?:git\+|git:|github:|gitlab:|bitbucket:|https?:|ssh:)|^[\w.-]+\/[\w.-]+(?:#.*)?$/i;

/** Which public registry package a server runs. Null for local code, git/URL sources and private registries. */
export function packageOf(server: McpServerEntry): PackageRef | null {
  const launch = launchOf(server);
  if (!launch || launch.customRegistry) return null;
  const { ecosystem, raw } = launch;
  if (/^[./~]|^[A-Za-z]:[\\/]/.test(raw) || REMOTE_SOURCE_RE.test(raw)) return null;
  if (ecosystem === "npm") {
    const { name, spec } = parseNpmSpec(raw);
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || REMOTE_SOURCE_RE.test(spec)) return null;
    return { ecosystem, name, spec, pinned: /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(spec) };
  }
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:(==|@)([^\s,;]+)|[<>=!~].*)?$/.exec(raw);
  if (!m?.[1]) return null;
  const spec = m[3] === "latest" ? "" : (m[3] ?? "");
  return { ecosystem, name: m[1], spec, pinned: /^\d+(?:\.\d+)+[\w.+-]*$/.test(spec) };
}

/** How a server is started, safe to print or hand to an AI agent: credentials in arguments and URLs are masked. */
export function describeLaunch(server: McpServerEntry): string {
  if (server.url) {
    try {
      const url = new URL(server.url);
      const query = [...url.searchParams.keys()].map((k) => `${k}=${REDACTION_MASK}`).join("&");
      const path = url.pathname.split("/").map((seg) => (looksLikeSecretValue(seg) ? REDACTION_MASK : seg)).join("/");
      return `${url.protocol}//${url.host}${path === "/" ? "" : path}${query ? `?${query}` : ""}`;
    } catch {
      return redactSnippet(server.url);
    }
  }
  const words = [server.command ?? "", ...server.args].map((arg, i, all) => {
    const flag = all[i - 1] ?? "";
    if (i > 1 && flag.startsWith("-") && !flag.includes("=") && SECRET_KEY_RE.test(flag) && !arg.startsWith("-")) return REDACTION_MASK;
    return TOKEN_SHAPE_RE.test(arg) ? arg.replace(new RegExp(TOKEN_SHAPE_RE.source, "g"), (t) => maskSecret(t)) : arg;
  });
  return redactSnippet(words.join(" ").trim());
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

/** An env var or header that holds a credential, judged by its name or the shape of its value. */
export function isSecretEntry(key: string, value: string): boolean {
  return (SECRET_KEY_RE.test(key) && !/PATH$/i.test(key)) || TOKEN_SHAPE_RE.test(value);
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
      ruleId: "VD-MCP-007",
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
        describeLaunch(server),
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
  if (
    /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|python3?|node|iex|Invoke-Expression)\b/i.test(commandLine) ||
    /\b(?:(?:ba|z|da)?sh|eval|source)\b[^|]*(?:<\(|\$\(|`)\s*(?:curl|wget)\b/i.test(commandLine)
  ) {
    add(
      "critical",
      "MCP server launched by piping a download into a shell",
      describeLaunch(server).slice(0, 120),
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
  const launch = launchOf(server);
  if (launch && REMOTE_SOURCE_RE.test(launch.raw) && !/[#@][0-9a-f]{40}\b/i.test(launch.raw)) {
    add(
      "medium",
      "MCP server runs code straight from a git repo or URL",
      launch.raw,
      `Every launch of "${server.name}" fetches whatever ${launch.raw} serves at that moment. Anyone who can push there can run code on your machine.`,
      "Pin it to a full 40-character commit hash you have reviewed, or use a published package with an exact version.",
    );
  }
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
