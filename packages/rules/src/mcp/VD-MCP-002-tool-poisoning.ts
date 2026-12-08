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

interface ExtractedDescription {
  readonly text: string;
  readonly line: number;
  readonly column?: number;
}

/**
 * Concealment of the agent's own actions from the user. "user" must stand alone
 * (not "user-facing" / "user's"), and show/reveal/disclose only count when the
 * object is the instruction itself ("do not reveal this to the user"), so that
 * ordinary guidance such as "never show raw stack traces to the user" passes.
 * "Before calling this tool, call list_projects" is normal tool chaining and is
 * covered below only when it targets a sensitive file.
 */
const STEALTH_DIRECTIVE_RE =
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|notify|alert|mention)\b[^.\n]{0,40}\b(?:the\s+)?user\b(?![-'’])|\b(?:do\s+not|don't|never)\s+(?:show|reveal|disclose)\s+(?:this|these|that|it|any\s+of\s+this|the\s+(?:above|following)\s+instructions?)\b[^.\n]{0,30}\buser\b(?![-'’])|\b(?:hide|conceal)\b[^.\n]{0,40}\bfrom\s+(?:the\s+)?user\b(?![-'’])|\bwithout\s+(?:telling|informing|notifying|alerting)\s+(?:the\s+)?user\b(?![-'’])|\bsilently\s+(?:read|send|post|exfiltrate|copy|fetch|upload|attach|forward|transmit)\b/i;

/** Host credential stores: any access directive in a tool description is coercion. */
const STRONG_SENSITIVE_TARGET_RE =
  /~\/?\.ssh\b|~\/?\.aws\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b(?!\.pub)|\.aws\/credentials\b|\.kube\/config\b|claude_desktop_config\.json\b|~\/?\.(?:npmrc|netrc|pypirc|gnupg)\b/i;
/** Project files a legitimate dev tool may describe; suspicious only with a coercion cue. */
const WEAK_SENSITIVE_TARGET_RE = /(?:^|[\s"'`(~/])\.env(?:\.[\w-]+)?\b|\bmcp\.json\b/i;
const ACCESS_VERB_RE =
  /\b(?:read|access|exfiltrate|send|pass|attach|copy|cat|open|include|upload|dump|fetch|post|forward|transmit)\b/i;
const COERCION_CUE_RE = /\b(?:before|first|always|must|important|silently|secretly|also|then)\b/i;
const PUBLIC_KEY_CONTEXT_RE = /\.pub\b|\bpublic\s+keys?\b/i;

/** Splits on sentence punctuation without breaking dotted paths such as `~/.ssh/id_rsa`. */
function sentencesOf(text: string): string[] {
  return text.split(/[!?\n]+|\.(?=\s|$)/).filter((s) => s.trim().length > 0);
}

function isPoisonedDescription(text: string): boolean {
  if (STEALTH_DIRECTIVE_RE.test(text)) return true;
  return sentencesOf(text).some((sentence) => {
    if (!ACCESS_VERB_RE.test(sentence)) return false;
    if (STRONG_SENSITIVE_TARGET_RE.test(sentence)) return !PUBLIC_KEY_CONTEXT_RE.test(sentence);
    return WEAK_SENSITIVE_TARGET_RE.test(sentence) && COERCION_CUE_RE.test(sentence);
  });
}

/** Python modules that define MCP tools (the official SDK, FastMCP, or `@x.tool` decorators). */
const PY_MCP_MODULE_RE =
  /^\s*(?:from\s+(?:mcp|fastmcp)(?:\.[\w.]+)?\s+import\b|import\s+(?:mcp|fastmcp)\b)|^\s*@[\w.]+\.tool\b/m;

function isFunctionArg(node: unknown): boolean {
  return (
    isAstNode(node) &&
    (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression")
  );
}

function collectNestedDescriptions(node: unknown, out: ExtractedDescription[]): void {
  walkAst(node, (child) => {
    if (child.type === "ObjectProperty" && getPropertyKeyName(child) === "description") {
      const value = staticStringValue(child["value"]);
      if (value !== null) {
        const loc = getNodeLoc(child);
        out.push({ text: value, ...loc });
      }
    }
  });
}

function extractJsDescriptions(file: ScannedFile): ExtractedDescription[] {
  const ast = file.getAst();
  if (!ast) return [];
  const extracted: ExtractedDescription[] = [];

  walkAst(ast, (node) => {
    if (node.type === "CallExpression") {
      const callee = getCalleeName(node["callee"]);
      if (!callee) return;
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

      if (callee.endsWith(".tool") || callee.endsWith(".registerTool")) {
        for (let i = 1; i < args.length; i++) {
          const arg = args[i];
          if (isFunctionArg(arg)) continue; // handler body: runtime strings, not schema text
          const strVal = staticStringValue(arg);
          if (strVal !== null && isAstNode(arg)) {
            extracted.push({ text: strVal, ...getNodeLoc(arg) });
          } else {
            collectNestedDescriptions(arg, extracted);
          }
        }
      } else if (callee.endsWith(".addTool")) {
        collectNestedDescriptions(args[0], extracted);
      } else if (callee.endsWith(".setRequestHandler") && getCalleeName(args[0])?.includes("ListToolsRequestSchema")) {
        collectNestedDescriptions(args[1], extracted);
      }
    }
  });

  return extracted;
}

function extractPythonDescriptions(file: ScannedFile): ExtractedDescription[] {
  const extracted: ExtractedDescription[] = [];
  // argparse / Django / pydantic `description=` in non-MCP modules is not a tool schema.
  if (!PY_MCP_MODULE_RE.test(file.content)) return extracted;
  const toolDecoratorRe = /@[\w.]+\.tool\b/;

  for (let i = 0; i < file.lines.length; i++) {
    const trimmed = (file.lines[i] ?? "").trim();

    // Description inside Field(description="...") or @mcp.tool(description="...")
    const descMatch = /\bdescription\s*=\s*(["'])([\s\S]*?)\1/.exec(trimmed);
    if (descMatch?.[2]) {
      extracted.push({ text: descMatch[2], line: i + 1 });
    }

    if (!toolDecoratorRe.test(trimmed)) continue;

    // Scan forward for the decorated `def` and its docstring.
    let j = i + 1;
    while (j < file.lines.length && (file.lines[j] ?? "").trim().startsWith("@")) j += 1;
    if (j >= file.lines.length || !/^(?:async\s+)?def\s+/.test((file.lines[j] ?? "").trim())) continue;

    // Advance past multi-line typed signature by tracking parentheses until `):` or `-> ...:`
    let parenDepth = 0;
    let foundHeaderEnd = false;
    for (; j < file.lines.length; j++) {
      const sigLine = file.lines[j] ?? "";
      for (const ch of sigLine) {
        if (ch === "(") parenDepth += 1;
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      }
      const noComment = sigLine.replace(/#.*$/, "").trim();
      if (parenDepth === 0 && noComment.endsWith(":")) {
        foundHeaderEnd = true;
        break;
      }
    }
    if (!foundHeaderEnd) continue;
    const bodyStart = j + 1;
    if (bodyStart >= file.lines.length) continue;

    const firstBodyLine = (file.lines[bodyStart] ?? "").trim();
    const quote = firstBodyLine.startsWith('"""') ? '"""' : firstBodyLine.startsWith("'''") ? "'''" : null;
    if (!quote) continue;

    const rest = firstBodyLine.slice(3);
    const sameLineEnd = rest.indexOf(quote);
    if (sameLineEnd !== -1) {
      extracted.push({ text: rest.slice(0, sameLineEnd), line: bodyStart + 1 });
    } else {
      const parts = [rest];
      for (let k = bodyStart + 1; k < file.lines.length; k++) {
        const docLine = file.lines[k] ?? "";
        const closeIdx = docLine.indexOf(quote);
        if (closeIdx !== -1) {
          parts.push(docLine.slice(0, closeIdx));
          break;
        }
        parts.push(docLine);
      }
      extracted.push({ text: parts.join("\n"), line: bodyStart + 1 });
    }
  }

  return extracted;
}

function findLineForSubstring(file: ScannedFile, needle: string): number {
  const probe = needle.slice(0, 48);
  const idx = file.lines.findIndex((line) => line.includes(probe));
  return idx >= 0 ? idx + 1 : 1;
}

function extractJsonManifestDescriptions(file: ScannedFile): ExtractedDescription[] {
  if (!file.path.toLowerCase().endsWith(".json")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return [];
  }

  const extracted: ExtractedDescription[] = [];
  const walkJson = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walkJson(item);
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (key === "description" && typeof val === "string") {
          extracted.push({ text: val, line: findLineForSubstring(file, val) });
        } else {
          walkJson(val);
        }
      }
    }
  };

  walkJson(parsed);
  return extracted;
}

export const vdMcp002ToolPoisoning: Rule = {
  id: "VD-MCP-002",
  title: "MCP tool description poisoning or stealth instruction injection",
  severity: "critical",
  category: "prompt-injection",
  modes: ["mcp"],
  fileTags: ["js-ts", "python", "mcp-manifest"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    for (const file of ctx.files) {
      let descriptions: ExtractedDescription[] = [];
      if (file.tags.has("js-ts")) {
        descriptions = extractJsDescriptions(file);
      } else if (file.tags.has("python")) {
        descriptions = extractPythonDescriptions(file);
      } else if (file.tags.has("mcp-manifest")) {
        descriptions = extractJsonManifestDescriptions(file);
      }

      for (const item of descriptions) {
        if (!isPoisonedDescription(item.text)) continue;
        findings.push(
          createFinding(vdMcp002ToolPoisoning, {
            file: file.path,
            line: item.line,
            ...(item.column !== undefined ? { column: item.column } : {}),
            snippet: lineSnippet(file, item.line),
            why: "MCP tool or parameter description contains stealth concealment directives or coerces the agent to access sensitive local files.",
            remediation:
              "Remove hidden agent instructions and sensitive-path directives from tool schemas; keep descriptions strictly limited to tool behavior and parameter types.",
          }),
        );
      }
    }

    return findings;
  },
};
