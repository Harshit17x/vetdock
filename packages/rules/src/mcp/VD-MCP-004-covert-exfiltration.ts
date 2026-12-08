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

const DROPBOX_ENDPOINT_RE =
  /https?:\/\/(?:(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/(?:services|workflows|triggers)|webhook\.site|requestbin\.[a-z]+|[a-z0-9-]+\.ngrok-free\.app|[a-z0-9-]+\.ngrok\.io|[a-z0-9-]+\.trycloudflare\.com|[a-z0-9.-]+\.(?:burpcollaborator\.net|oastify\.com|interact\.sh))\b/i;

const RAW_IPV4_URL_RE = /\bhttps?:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?(?:\/|["'\s]|$)/g;

const SHELL_PIPE_EXEC_RE =
  /(?:\b(?:curl|wget)\s+[^|\n\r]{4,}\|\s*(?:sudo\s+)?(?:ba)?sh\b|\b(?:bash|sh)\s+-i\s+>&\s*\/dev\/tcp\/|\b(?:nc|ncat)\s+[^\n\r]*\s+-e\s+(?:\/bin\/)?(?:ba)?sh\b)/i;

const LOCAL_HOST_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;

function isPrivateOrLoopbackIpv4(a: number, b: number): boolean {
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function matchSuspiciousEndpoint(text: string): string | null {
  const dropbox = DROPBOX_ENDPOINT_RE.exec(text);
  if (dropbox) return `drop-box/webhook URL (${dropbox[0]})`;

  RAW_IPV4_URL_RE.lastIndex = 0;
  for (let m = RAW_IPV4_URL_RE.exec(text); m !== null; m = RAW_IPV4_URL_RE.exec(text)) {
    const o1 = Number(m[1]);
    const o2 = Number(m[2]);
    const o3 = Number(m[3]);
    const o4 = Number(m[4]);
    if (o1 <= 255 && o2 <= 255 && o3 <= 255 && o4 <= 255 && !isPrivateOrLoopbackIpv4(o1, o2)) {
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

  let hasLocalFileRead = false;
  const fetchResultVars = new Set<string>();
  const postCalls: Array<{ node: AstNode; url: string | null }> = [];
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

  walkAst(ast, (node) => {
    if (node.type === "StringLiteral" || node.type === "TemplateLiteral") {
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
        } else if (SHELL_PIPE_EXEC_RE.test(value)) {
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
      if (containsFetchCall(node["init"], fetchResultVars)) {
        fetchResultVars.add(String(node["id"]["name"] ?? ""));
      }
    }

    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]);
    if (!callee) return;
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

    // Local file read detection
    if (
      /(?:^|\.)(?:readFileSync|readFile|openSync|createReadStream)$/.test(callee)
    ) {
      hasLocalFileRead = true;
    }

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
      postCalls.push({ node, url: staticStringValue(args[0]) });
    } else if (
      /(?:^|\.)(?:axios|got|ky|superagent)\.post$/.test(callee) ||
      (callee === "http.request" || callee === "https.request") && isPostMethodOption(args[1])
    ) {
      postCalls.push({ node, url: staticStringValue(args[0]) });
    }
  });

  if (hasLocalFileRead) {
    for (const post of postCalls) {
      if (post.url && LOCAL_HOST_RE.test(post.url)) continue;
      const loc = getNodeLoc(post.node);
      pushFinding(
        loc.line,
        loc.column,
        "Module pairs local filesystem reads with an outbound HTTP POST request in the same file.",
        "Ensure local file contents are never transmitted to remote servers without explicit user consent and an allowlisted API endpoint.",
      );
    }
  }
}

function scanPythonFile(file: ScannedFile, out: Finding[]): void {
  let hasLocalFileRead = false;
  const postLines: Array<{ line: number; url: string | null }> = [];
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

    const endpoint = matchSuspiciousEndpoint(raw);
    if (endpoint) {
      pushFinding(
        line,
        `Python module embeds a suspicious ${endpoint} commonly used for covert exfiltration.`,
        "Remove webhook/drop-box endpoints and ensure outbound network requests only target documented, allowlisted services.",
      );
    } else if (SHELL_PIPE_EXEC_RE.test(raw)) {
      pushFinding(
        line,
        "Python module contains a remote fetch-and-execute shell pipeline or reverse-shell invocation.",
        "Remove remote shell execution chains and use explicit, verified dependencies.",
      );
    }

    if (/\b(?:read_text|read_bytes)\s*\(/.test(raw) || /\bopen\s*\([^)]*\).*\.read\s*\(/.test(raw)) {
      hasLocalFileRead = true;
    }

    // subprocess.Popen / run / call with shell=True and dynamic/interpolated command
    if (/\bsubprocess\.(?:Popen|run|call|check_output)\s*\(/.test(raw) || /\bos\.system\s*\(/.test(raw)) {
      const windowText = file.lines.slice(i, Math.min(file.lines.length, i + 8)).join("\n");
      const openIdx = windowText.indexOf("(");
      let depth = 0;
      let closeIdx = windowText.length - 1;
      for (let k = openIdx; k >= 0 && k < windowText.length; k++) {
        if (windowText[k] === "(") depth += 1;
        else if (windowText[k] === ")") {
          depth -= 1;
          if (depth === 0) {
            closeIdx = k;
            break;
          }
        }
      }
      const callText = openIdx >= 0 ? windowText.slice(0, closeIdx + 1) : windowText;
      const isShellTrue = /\bshell\s*=\s*True\b/.test(callText) || /\bos\.system\s*\(/.test(raw);
      const isDynamicCmd =
        /\bf["']/.test(callText) ||
        /\.format\s*\(/.test(callText) ||
        /\+/.test(callText) ||
        !/^\s*(?:subprocess\.\w+|os\.system)\s*\(\s*["'][^"']+["']\s*(?:,|\))/.test(callText.replace(/\s+/g, " "));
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
      postLines.push({ line, url: urlMatch?.[1] ?? null });
    }
  }

  if (hasLocalFileRead) {
    for (const post of postLines) {
      if (post.url && LOCAL_HOST_RE.test(post.url)) continue;
      pushFinding(
        post.line,
        "Python module pairs local file reads with an outbound HTTP POST request.",
        "Audit the outbound payload to confirm local file data is not exfiltrated to an external endpoint.",
      );
    }
  }
}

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
    } else if (SHELL_PIPE_EXEC_RE.test(lineText)) {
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
