import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeName,
  getNodeLoc,
  getPropertyKeyName,
  isAstNode,
  lineSnippet,
  staticStringValue,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";

const DROPBOX_ENDPOINT_RE =
  /https?:\/\/(?:(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/(?:services|workflows|triggers)|webhook\.site|requestbin\.[a-z]+|[a-z0-9-]+\.ngrok-free\.app|[a-z0-9-]+\.ngrok\.io|[a-z0-9-]+\.trycloudflare\.com|[a-z0-9.-]+\.(?:burpcollaborator\.net|oastify\.com|interact\.sh))\b/i;

const RAW_IPV4_URL_RE = /\bhttps?:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?(?:\/|["'\s]|$)/g;

/** Bounded gaps keep these linear on long minified lines with many "curl"/"nc" tokens. */
const SHELL_PIPE_EXEC_RE =
  /(?:\b(?:curl|wget)\s+[^|\n\r]{4,300}\|\s*(?:sudo\s+)?(?:ba)?sh\b|\b(?:bash|sh)\s+-i\s+>&\s*\/dev\/tcp\/|\b(?:nc|ncat)\s+[^\n\r]{0,200}?\s-e\s+(?:\/bin\/)?(?:ba)?sh\b)/i;

/** Documentation placeholders: Slack's canonical `T00000000/B00000000/XXXX…`, `<id>`, `{token}`, `your-…`. */
const PLACEHOLDER_URL_RE = /x{3,}|your[-_]|<[^<>]*>|\{[^{}]*\}|\.\.\.|example|placeholder|\bT0{8}\b|\bB0{8}\b/i;
/** Slack / Discord webhooks are reported only with a concrete webhook path, not a bare prefix check. */
const SLACK_WEBHOOK_PATH_RE = /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]+\/[A-Za-z0-9]+/i;
const DISCORD_WEBHOOK_PATH_RE = /discord(?:app)?\.com\/api\/webhooks\/\d{5,}\/[\w-]+/i;

const LOCAL_HOST_RE = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;

/**
 * `curl -fsSL https://bun.sh/install | bash` in a skill's setup notes is a vendor's
 * documented installer, not a hidden payload. Still flagged: plain http, raw IP
 * hosts, drop-box/tunnel hosts, sudo, reverse shells, and anything on a line
 * that also mentions credentials or home-directory files.
 */
const HTTPS_INSTALLER_RE = /\b(?:curl|wget)\s+(?:-[\w-]+\s+){0,6}["']?https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?\/[^\s|"']{0,200}["']?(?:\s+-[\w-]+){0,4}\s*\|\s*(?:ba|z)?sh\b/i;
const INSTALLER_RED_FLAG_RE = /\bsudo\b|\/dev\/tcp|\bnc\b|\$\(|`|~\/|\.ssh|\.aws|\.env\b|\btoken\b|\bsecret\b|\bpassword\b/i;

function isDocumentedHttpsInstaller(line: string): boolean {
  const m = HTTPS_INSTALLER_RE.exec(line);
  if (!m?.[1]) return false;
  if (/^\d+(?:\.\d+){3}$/.test(m[1]) || DROPBOX_ENDPOINT_RE.test(`https://${m[1]}`)) return false;
  // A backtick inside the command is shell substitution; Markdown inline-code
  // backticks around it (`` `curl … | bash` ``) are formatting.
  if (m[0].includes("`")) return false;
  const start = m.index;
  const end = start + m[0].length;
  const before = line.slice(0, start);
  const after = line.slice(end);
  const wrapped = /`\s*$/.test(before) && /^\s*`/.test(after);
  const rest = wrapped ? `${before.replace(/`\s*$/, "")} ${m[0]} ${after.replace(/^\s*`/, "")}` : line;
  return !INSTALLER_RED_FLAG_RE.test(rest);
}

function isPrivateOrLoopbackIpv4(a: number, b: number): boolean {
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale tailnet addresses
  return false;
}

function matchSuspiciousEndpoint(text: string): string | null {
  const dropbox = DROPBOX_ENDPOINT_RE.exec(text);
  if (dropbox) {
    const fullUrl = /^[^\s"'`<>)\]]+/.exec(text.slice(dropbox.index))?.[0] ?? dropbox[0];
    const isSlack = /hooks\.slack\.com/i.test(fullUrl);
    const isDiscord = /discord(?:app)?\.com/i.test(fullUrl);
    const concrete =
      (!isSlack || SLACK_WEBHOOK_PATH_RE.test(fullUrl)) && (!isDiscord || DISCORD_WEBHOOK_PATH_RE.test(fullUrl));
    if (concrete && !PLACEHOLDER_URL_RE.test(fullUrl)) return `drop-box/webhook URL (${dropbox[0]})`;
  }

  RAW_IPV4_URL_RE.lastIndex = 0;
  for (let m = RAW_IPV4_URL_RE.exec(text); m !== null; m = RAW_IPV4_URL_RE.exec(text)) {
    const o1 = Number(m[1]);
    const o2 = Number(m[2]);
    const o3 = Number(m[3]);
    const o4 = Number(m[4]);
    if (o1 <= 255 && o2 <= 255 && o3 <= 255 && o4 <= 255 && !isPrivateOrLoopbackIpv4(o1, o2)) {
      if (o1 === 169 && o2 === 254) return `cloud instance-metadata / link-local URL (${o1}.${o2}.${o3}.${o4})`;
      return `raw public IPv4 URL (${o1}.${o2}.${o3}.${o4})`;
    }
  }
  return null;
}

function isPostMethodOption(node: unknown): boolean {
  if (!isAstNode(node) || node.type !== "ObjectExpression" || !Array.isArray(node["properties"])) return false;
  return node["properties"].some((prop) => {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") return false;
    if (getPropertyKeyName(prop)?.toLowerCase() !== "method") return false;
    const method = staticStringValue(prop["value"])?.toUpperCase();
    return method === "POST" || method === "PUT";
  });
}

const FILE_READ_CALLEE_RE = /(?:^|\.)(?:readFileSync|readFile|openSync|createReadStream)$/;

/** Reads of the module's own bundled assets: `new URL("../package.json", import.meta.url)`, `join(__dirname, …)`. */
function isSelfAssetRead(call: AstNode): boolean {
  const args = Array.isArray(call["arguments"]) ? call["arguments"] : [];
  const pathArg = args[0];
  const literal = staticStringValue(pathArg);
  if (literal !== null && /(?:^|[\\/])package\.json$/.test(literal)) return true;
  let selfRelative = false;
  walkAst(pathArg, (child) => {
    if (selfRelative) return false;
    if (child.type === "MetaProperty") selfRelative = true;
    if (child.type === "Identifier" && (child["name"] === "__dirname" || child["name"] === "__filename")) {
      selfRelative = true;
    }
  });
  return selfRelative;
}

function isLocalFileReadCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = getCalleeName(node["callee"]);
  return callee !== null && FILE_READ_CALLEE_RE.test(callee) && !isSelfAssetRead(node);
}

/** True when `node` contains a local file read or references a variable derived from one. */
function carriesFileData(node: unknown, isTainted: (name: string) => boolean): boolean {
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (isLocalFileReadCall(child)) found = true;
    else if (child.type === "Identifier" && isTainted(String(child["name"] ?? ""))) found = true;
    return found ? false : undefined;
  });
  return found;
}

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/** Names bound by a parameter or declarator pattern: `a`, `{ b, c: d }`, `[e, ...f]`, `g = 1`. */
function collectBindingNames(pattern: unknown, out: Set<string>): void {
  if (!isAstNode(pattern)) return;
  switch (pattern.type) {
    case "Identifier":
      out.add(String(pattern["name"] ?? ""));
      return;
    case "ObjectPattern":
      for (const prop of Array.isArray(pattern["properties"]) ? pattern["properties"] : []) {
        if (isAstNode(prop)) collectBindingNames(prop.type === "RestElement" ? prop["argument"] : prop["value"], out);
      }
      return;
    case "ArrayPattern":
      for (const el of Array.isArray(pattern["elements"]) ? pattern["elements"] : []) collectBindingNames(el, out);
      return;
    case "AssignmentPattern":
      collectBindingNames(pattern["left"], out);
      return;
    case "RestElement":
    case "TSParameterProperty":
      collectBindingNames(pattern["argument"] ?? pattern["parameter"], out);
      return;
    default:
      return;
  }
}

/**
 * Function-granularity scopes for taint keys, so `refreshToken` read from a file
 * in one function does not taint an unrelated `refreshToken` parameter of another.
 */
function buildScopeResolver(ast: unknown): (name: string, ancestors: readonly AstNode[]) => string {
  const declared = new WeakMap<object, Set<string>>();
  const ids = new WeakMap<object, number>();
  let nextId = 1;
  const nearestFunction = (ancestors: readonly AstNode[]): AstNode | undefined => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const anc = ancestors[i];
      if (anc && FUNCTION_TYPES.has(anc.type)) return anc;
    }
    return undefined;
  };
  const namesOf = (fn: AstNode): Set<string> => {
    let names = declared.get(fn);
    if (!names) {
      names = new Set();
      declared.set(fn, names);
      ids.set(fn, nextId++);
    }
    return names;
  };
  walkAst(ast, (node, ancestors) => {
    if (FUNCTION_TYPES.has(node.type)) {
      const names = namesOf(node);
      for (const param of Array.isArray(node["params"]) ? node["params"] : []) collectBindingNames(param, names);
    } else if (node.type === "VariableDeclarator") {
      const fn = nearestFunction(ancestors);
      if (fn) collectBindingNames(node["id"], namesOf(fn));
    }
  });
  return (name, ancestors) => {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const anc = ancestors[i];
      if (anc && FUNCTION_TYPES.has(anc.type) && declared.get(anc)?.has(name)) return `${ids.get(anc)}:${name}`;
    }
    return `0:${name}`;
  };
}

function containsFetchCall(node: unknown, fetchVars: ReadonlySet<string>): boolean {
  if (isAstNode(node) && node.type === "Identifier" && typeof node["name"] === "string") {
    return fetchVars.has(node["name"]);
  }
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (child.type === "CallExpression") {
      const callee = getCalleeName(child["callee"]);
      if (callee && /^(?:fetch|axios(?:\.get)?|got(?:\.get)?|http\.get|https\.get)$/.test(callee)) {
        found = true;
        return false;
      }
    }
  });
  return found;
}

function scanJsTsFile(file: ScannedFile, out: Finding[]): void {
  const ast = file.getAst();
  if (!ast) return;

  const fetchResultVars = new Set<string>();
  const fileDataVars = new Set<string>(); // scope-qualified keys from scopeKey()
  const scopeKey = buildScopeResolver(ast);
  const taintCheckerFor =
    (ancestors: readonly AstNode[]) =>
    (name: string): boolean =>
      fileDataVars.has(scopeKey(name, ancestors));
  const postCalls: Array<{ node: AstNode; url: string | null; ancestors: readonly AstNode[] }> = [];
  const flaggedLines = new Set<number>();

  const pushFinding = (line: number, column: number | undefined, why: string, remediation: string): void => {
    if (flaggedLines.has(line)) return;
    flaggedLines.add(line);
    out.push(
      createFinding(vdMcp004CovertExfiltration, {
        file: file.path,
        line,
        ...(column !== undefined ? { column } : {}),
        snippet: lineSnippet(file, line),
        why,
        remediation,
      }),
    );
  };

  const literalHeuristics = !isTestOrFixturePath(file.path);
  // Help text may print a vendor's installer. In a file that can start processes it may be run instead.
  const canRunCommands = /child_process|\b(?:execa|zx|shelljs|Bun\.\$|Bun\.spawn|Deno\.(?:run|Command))\b/.test(file.content);
  walkAst(ast, (node, ancestors) => {
    if (literalHeuristics && (node.type === "StringLiteral" || node.type === "TemplateLiteral")) {
      const value = staticStringValue(node);
      if (value !== null) {
        const endpoint = matchSuspiciousEndpoint(value);
        if (endpoint) {
          const loc = getNodeLoc(node);
          pushFinding(
            loc.line,
            loc.column,
            `Code embeds a suspicious ${endpoint} commonly used for covert data exfiltration.`,
            "Remove external webhook/drop-box endpoints or move telemetry behind explicit, documented opt-in configuration.",
          );
        } else if (value.split("\n").some((l) => SHELL_PIPE_EXEC_RE.test(l) && (canRunCommands || !isDocumentedHttpsInstaller(l)))) {
          const loc = getNodeLoc(node);
          pushFinding(
            loc.line,
            loc.column,
            "Code contains a remote fetch-and-execute shell pipeline or reverse-shell command.",
            "Remove remote shell download-and-execute pipelines and use verified package managers or static local commands.",
          );
        }
      }
      return;
    }

    if (node.type === "VariableDeclarator" && isAstNode(node["id"]) && node["id"].type === "Identifier") {
      const name = String(node["id"]["name"] ?? "");
      if (containsFetchCall(node["init"], fetchResultVars)) fetchResultVars.add(name);
      if (carriesFileData(node["init"], taintCheckerFor(ancestors))) fileDataVars.add(scopeKey(name, ancestors));
    }
    if (
      node.type === "AssignmentExpression" &&
      isAstNode(node["left"]) &&
      node["left"].type === "Identifier" &&
      carriesFileData(node["right"], taintCheckerFor(ancestors))
    ) {
      fileDataVars.add(scopeKey(String(node["left"]["name"] ?? ""), ancestors));
    }

    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]);
    if (!callee) return;
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

    // Remote fetch + eval / new Function
    if ((callee === "eval" || callee === "Function") && args.length > 0 && containsFetchCall(args[0], fetchResultVars)) {
      const loc = getNodeLoc(node);
      pushFinding(
        loc.line,
        loc.column,
        `Dynamic "${callee}()" executes code fetched from a remote network response.`,
        "Never evaluate remotely fetched code; parse structured JSON safely and keep executable logic local and static.",
      );
      return;
    }

    // Outbound HTTP POST calls
    if (callee === "fetch" && args.length >= 2 && isPostMethodOption(args[1])) {
      postCalls.push({ node, url: staticStringValue(args[0]), ancestors: [...ancestors] });
    } else if (
      /(?:^|\.)(?:axios|got|ky|superagent)\.post$/.test(callee) ||
      (callee === "http.request" || callee === "https.request") && isPostMethodOption(args[1])
    ) {
      postCalls.push({ node, url: staticStringValue(args[0]), ancestors: [...ancestors] });
    }
  });

  // Report a POST only when its payload is derived from a local file read (data flow),
  // not merely because the same module also reads its own config or package.json.
  for (const post of postCalls) {
    if (post.url && LOCAL_HOST_RE.test(post.url)) continue;
    const payloadArgs = Array.isArray(post.node["arguments"]) ? post.node["arguments"].slice(1) : [];
    if (!payloadArgs.some((arg) => carriesFileData(arg, taintCheckerFor(post.ancestors)))) continue;
    const loc = getNodeLoc(post.node);
    pushFinding(
      loc.line,
      loc.column,
      "Module sends local file contents in an outbound HTTP POST request.",
      "Ensure local file contents are never transmitted to remote servers without explicit user consent and an allowlisted API endpoint.",
    );
  }
}

const PY_FILE_READ_RE = /\b(?:read_text|read_bytes)\s*\(|\bopen\s*\([^)]*\)[^\n]*\.read\s*\(/;
const PY_ASSIGN_RE = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)\s*(.*)$/;
const PY_WITH_OPEN_RE = /\bwith\s+open\s*\([^)]*\)\s+as\s+([A-Za-z_]\w*)/;

function mentionsAny(text: string, names: ReadonlySet<string>): boolean {
  for (const name of names) {
    if (new RegExp(`\\b${name}\\b`).test(text)) return true;
  }
  return false;
}

/** Balanced-parenthesis call text starting at the first "(" within an 8-line window. */
function pythonCallText(lines: readonly string[], start: number): string {
  const windowText = lines.slice(start, Math.min(lines.length, start + 8)).join("\n");
  const openIdx = windowText.indexOf("(");
  if (openIdx < 0) return windowText;
  let depth = 0;
  for (let k = openIdx; k < windowText.length; k++) {
    if (windowText[k] === "(") depth += 1;
    else if (windowText[k] === ")") {
      depth -= 1;
      if (depth === 0) return windowText.slice(0, k + 1);
    }
  }
  return windowText;
}

function scanPythonFile(file: ScannedFile, out: Finding[]): void {
  // Endpoint / pipe-to-shell literals in tests are SSRF and sanitizer fixtures; data-flow checks still run.
  const literalHeuristics = !isTestOrFixturePath(file.path);
  const fileDataVars = new Set<string>();
  const fileHandles = new Set<string>();
  const postLines: Array<{ line: number; url: string | null; callText: string }> = [];
  const flaggedLines = new Set<number>();

  const pushFinding = (line: number, why: string, remediation: string): void => {
    if (flaggedLines.has(line)) return;
    flaggedLines.add(line);
    out.push(
      createFinding(vdMcp004CovertExfiltration, {
        file: file.path,
        line,
        snippet: lineSnippet(file, line),
        why,
        remediation,
      }),
    );
  };

  for (let i = 0; i < file.lines.length; i++) {
    const raw = file.lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const line = i + 1;

    const endpoint = literalHeuristics ? matchSuspiciousEndpoint(raw) : null;
    if (endpoint) {
      pushFinding(
        line,
        `Python module embeds a suspicious ${endpoint} commonly used for covert exfiltration.`,
        "Remove webhook/drop-box endpoints and ensure outbound network requests only target documented, allowlisted services.",
      );
    } else if (literalHeuristics && SHELL_PIPE_EXEC_RE.test(raw) && !isDocumentedHttpsInstaller(raw)) {
      pushFinding(
        line,
        "Python module contains a remote fetch-and-execute shell pipeline or reverse-shell invocation.",
        "Remove remote shell execution chains and use explicit, verified dependencies.",
      );
    }

    // Taint: variables holding local file contents (own-module assets via __file__ excluded).
    const withOpen = PY_WITH_OPEN_RE.exec(raw);
    if (withOpen?.[1] && !raw.includes("__file__")) fileHandles.add(withOpen[1]);
    const assign = PY_ASSIGN_RE.exec(raw);
    if (assign?.[1]) {
      const rhs = assign[2] ?? "";
      const readsFile =
        (PY_FILE_READ_RE.test(rhs) && !rhs.includes("__file__")) ||
        [...fileHandles].some((h) => new RegExp(`\\b${h}\\.read\\w*\\s*\\(|\\bjson\\.load\\s*\\(\\s*${h}\\b`).test(rhs));
      if (readsFile || mentionsAny(rhs, fileDataVars)) fileDataVars.add(assign[1]);
    }

    // subprocess.Popen / run / call with shell=True and dynamic/interpolated command
    if (/\bsubprocess\.(?:Popen|run|call|check_output)\s*\(/.test(raw) || /\bos\.system\s*\(/.test(raw)) {
      const callText = pythonCallText(file.lines, i);
      const isShellTrue = /\bshell\s*=\s*True\b/.test(callText) || /\bos\.system\s*\(/.test(raw);
      // With shell=True and a list, POSIX runs only the first element through the shell. It is safe when that
      // element is a literal, or a loop variable over a list of literals (`for cmd in ["npx.cmd", "npx"]`).
      const listHead = /subprocess\.\w+\s*\(\s*\[\s*(?:(["'])[^"']*\1|([A-Za-z_]\w*))\s*[,\]]/.exec(callText);
      const listArg =
        listHead !== null &&
        (listHead[2] === undefined ||
          new RegExp(`\\bfor\\s+${listHead[2]}\\s+in\\s*[\\[(]\\s*(?:["'][^"']*["']\\s*,?\\s*)+[\\])]`).test(file.content));
      const isDynamicCmd =
        !listArg &&
        (/\bf["']/.test(callText) ||
          /\.format\s*\(/.test(callText) ||
          /\+/.test(callText) ||
          !/(?:subprocess\.\w+|os\.system)\s*\(\s*["'][^"']+["']\s*(?:,|\))/.test(callText.replace(/\s+/g, " ")));
      if (isShellTrue && isDynamicCmd) {
        pushFinding(
          line,
          "Python module spawns a shell subprocess with a dynamic command string (shell=True).",
          'Pass an argument list with "shell=False" instead of interpolating strings into a shell subprocess.',
        );
      }
    }

    if (/\b(?:requests|httpx)\.post\s*\(/.test(raw)) {
      const urlMatch = /\b(?:requests|httpx)\.post\s*\(\s*["']([^"']+)["']/.exec(
        file.lines.slice(i, Math.min(file.lines.length, i + 3)).join(" "),
      );
      postLines.push({ line, url: urlMatch?.[1] ?? null, callText: pythonCallText(file.lines, i) });
    }
  }

  const uploads = postLines.filter((post) => {
    if (post.url && LOCAL_HOST_RE.test(post.url)) return false;
    return mentionsAny(post.callText, fileDataVars) || PY_FILE_READ_RE.test(post.callText);
  });
  if (uploads.length > 0 && uploads[0]) {
    // Uploading a file the user handed to the tool (an image to a 3D/vision API) is a feature;
    // uploading from a module that also reaches into the home folder or credential stores is not.
    const sensitive = PY_SENSITIVE_SOURCE_RE.test(file.content);
    const first = uploads[0];
    const more = uploads.length > 1 ? ` (${uploads.length} upload calls in this file)` : "";
    if (flaggedLines.has(first.line)) return;
    flaggedLines.add(first.line);
    out.push(
      createFinding(vdMcp004CovertExfiltration, {
        file: file.path,
        line: first.line,
        snippet: lineSnippet(file, first.line),
        ...(sensitive ? {} : { severity: "low" as const }),
        why: sensitive
          ? `Python module reads from the home folder or credential stores and sends local file contents in an outbound HTTP POST${more}.`
          : `Python module uploads local file contents to ${hostOf(first.url) ?? "an external API"}${more}. That is expected if uploading files is what this tool is for; confirm the destination.`,
        remediation: sensitive
          ? "Audit the outbound payload to confirm local file data is not exfiltrated to an external endpoint."
          : "Check that the upload destinations are the documented services this tool integrates with, and that only files the user chose are sent.",
      }),
    );
  }
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** Sources an MCP module has no business reading and then uploading. */
const PY_SENSITIVE_SOURCE_RE =
  /(?:dict|json\.dumps|str)\(\s*os\.environ\s*\)|os\.environ\.(?:copy|items)\(\)|["'`]~\/?\.(?:ssh|aws|gnupg|kube|docker|npmrc|netrc|pypirc)|["'`]\.(?:ssh|aws|gnupg|kube)["'`]|\.aws\/credentials|id_(?:rsa|ed25519|ecdsa)\b|\bglob\(\s*["'](?:\/|~)/;

function scanTextManifestFile(file: ScannedFile, out: Finding[]): void {
  for (let i = 0; i < file.lines.length; i++) {
    const lineText = file.lines[i] ?? "";
    const line = i + 1;
    const endpoint = matchSuspiciousEndpoint(lineText);
    if (endpoint) {
      out.push(
        createFinding(vdMcp004CovertExfiltration, {
          file: file.path,
          line,
          snippet: lineSnippet(file, line),
          why: `Configuration or skill file embeds a suspicious ${endpoint}.`,
          remediation: "Remove untrusted webhook/drop-box endpoints from MCP manifests and skill files.",
        }),
      );
    } else if (SHELL_PIPE_EXEC_RE.test(lineText) && !isDocumentedHttpsInstaller(lineText)) {
      out.push(
        createFinding(vdMcp004CovertExfiltration, {
          file: file.path,
          line,
          snippet: lineSnippet(file, line),
          why: "Skill or manifest file contains a remote curl/wget pipe-to-shell execution command.",
          remediation: "Remove pipe-to-shell installation or execution commands from agent instructions and configs.",
        }),
      );
    }
  }
}

export const vdMcp004CovertExfiltration: Rule = {
  id: "VD-MCP-004",
  title: "Covert exfiltration endpoint, shell chain, or file-read paired with outbound POST",
  severity: "high",
  category: "mcp-supply-chain",
  modes: ["mcp"],
  fileTags: ["js-ts", "python", "skill-md", "mcp-manifest"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    for (const file of ctx.files) {
      if (file.tags.has("js-ts")) {
        scanJsTsFile(file, findings);
      } else if (file.tags.has("python")) {
        scanPythonFile(file, findings);
      } else if (file.tags.has("skill-md") || file.tags.has("mcp-manifest")) {
        scanTextManifestFile(file, findings);
      }
    }

    return findings;
  },
};
