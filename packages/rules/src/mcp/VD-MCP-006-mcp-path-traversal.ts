import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import { getCalleeName, getNodeLoc, isAstNode, lineSnippet, walkAst, type AstNode } from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

/** Calls that register an MCP tool; their function arguments receive model-controlled input. */
const TOOL_REGISTRATION = /(?:^|\.)(?:tool|registerTool|addTool|setRequestHandler)$/;

/** fs calls whose first argument is a path that is read, written or removed. */
const FS_SINK =
  /(?:^|\.)(?:readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|createReadStream|createWriteStream|open|openSync|unlink|unlinkSync|rm|rmSync|readdir|readdirSync|copyFile|copyFileSync|rename|renameSync)$/;

/** Path builders that keep a tainted segment tainted. */
const PATH_BUILDER = /^(?:path\.)?(?:join|resolve|normalize)$|^(?:path\.posix|path\.win32)\.(?:join|resolve|normalize)$/;

/** Helpers that conventionally check that a path stays inside a root. */
const CONTAINMENT_HELPER = /(?:^|\.)(?:isWithin\w*|isInside\w*|isPathInside|isSubPath|isSubdir\w*|assertWithin\w*|ensureWithin\w*|assertInside\w*)$/;

const FUNCTION_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

const WHY = "An MCP tool passes a model-supplied path to the filesystem without checking that it stays inside an allowed root.";
const FIX =
  'Resolve the path against a fixed root and refuse anything outside it, e.g. `const full = path.resolve(ROOT, p); if (!full.startsWith(ROOT + path.sep)) throw new Error("outside root");`.';

function patternNames(node: unknown, out: Set<string>): void {
  if (!isAstNode(node)) return;
  if (node.type === "Identifier") out.add(String(node["name"]));
  else if (node.type === "ObjectPattern" && Array.isArray(node["properties"])) {
    for (const prop of node["properties"]) {
      if (!isAstNode(prop)) continue;
      patternNames(prop.type === "RestElement" ? prop["argument"] : prop["value"], out);
    }
  } else if (node.type === "ArrayPattern" && Array.isArray(node["elements"])) {
    for (const el of node["elements"]) patternNames(el, out);
  } else if (node.type === "AssignmentPattern") patternNames(node["left"], out);
  else if (node.type === "RestElement") patternNames(node["argument"], out);
}

/** Whether an expression carries a tainted value (directly, by member access, path building or a template). */
function isTainted(node: unknown, tainted: ReadonlySet<string>): boolean {
  if (!isAstNode(node)) return false;
  switch (node.type) {
    case "Identifier":
      return tainted.has(String(node["name"]));
    case "MemberExpression":
    case "OptionalMemberExpression":
      return isTainted(node["object"], tainted);
    case "AwaitExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return isTainted(node["argument"] ?? node["expression"], tainted);
    case "TemplateLiteral":
      return Array.isArray(node["expressions"]) && node["expressions"].some((e) => isTainted(e, tainted));
    case "BinaryExpression":
      return node["operator"] === "+" && (isTainted(node["left"], tainted) || isTainted(node["right"], tainted));
    case "CallExpression": {
      const callee = getCalleeName(node["callee"]) ?? "";
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
      return PATH_BUILDER.test(callee) && args.some((a) => isTainted(a, tainted));
    }
    default:
      return false;
  }
}

function scanHandler(handler: AstNode, file: ScannedFile, out: Finding[]): void {
  const tainted = new Set<string>();
  for (const param of Array.isArray(handler["params"]) ? handler["params"] : []) patternNames(param, tainted);
  if (tainted.size === 0) return;

  const sinks: AstNode[] = [];
  let guarded = false;
  // Source order: a variable is tainted from its declaration on.
  walkAst(handler["body"], (node) => {
    if (node.type === "VariableDeclarator" && isTainted(node["init"], tainted)) patternNames(node["id"], tainted);
    if (node.type === "AssignmentExpression" && isTainted(node["right"], tainted)) patternNames(node["left"], tainted);
    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]) ?? "";
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
    const calleeNode = node["callee"];
    if (
      (CONTAINMENT_HELPER.test(callee) && args.some((a) => isTainted(a, tainted))) ||
      (/(?:^|\.)relative$/.test(callee) && args.some((a) => isTainted(a, tainted))) ||
      (isAstNode(calleeNode) &&
        calleeNode.type === "MemberExpression" &&
        /^startsWith$/.test(String(isAstNode(calleeNode["property"]) ? calleeNode["property"]["name"] : "")) &&
        isTainted(calleeNode["object"], tainted))
    ) {
      guarded = true;
    }
    if (FS_SINK.test(callee) && isTainted(args[0], tainted)) sinks.push(node);
  });
  if (guarded) return;

  const lines = new Set<number>();
  for (const sink of sinks) {
    const loc = getNodeLoc(sink);
    if (lines.has(loc.line)) continue;
    lines.add(loc.line);
    out.push(
      createFinding(vdMcp006McpPathTraversal, {
        file: file.path,
        line: loc.line,
        ...(loc.column !== undefined ? { column: loc.column } : {}),
        snippet: lineSnippet(file, loc.line),
        why: WHY,
        remediation: FIX,
      }),
    );
  }
}

function scanJsTsFile(file: ScannedFile, out: Finding[]): void {
  const ast = file.getAst();
  if (!ast) return;
  walkAst(ast, (node) => {
    if (node.type !== "CallExpression" || !TOOL_REGISTRATION.test(getCalleeName(node["callee"]) ?? "")) return;
    for (const arg of Array.isArray(node["arguments"]) ? node["arguments"] : []) {
      if (isAstNode(arg) && FUNCTION_TYPES.has(arg.type)) scanHandler(arg, file, out);
    }
  });
}

const PY_TOOL_DECORATOR = /^\s*@\s*[\w.]*\btool\s*(?:\(.*\))?\s*$/;
const PY_DEF = /^(\s*)(?:async\s+)?def\s+\w+\s*\(([^)]*)\)/;
const PY_GUARD = /\.parents?\s*(?:!=|==)|\b(?:not\s+)?in\s+[\w.()]+\.parents\b|\.is_relative_to\s*\(|\.relative_to\s*\(|os\.path\.commonpath\s*\(|\.startswith\s*\(|\bis_within\w*\s*\(|\bis_inside\w*\s*\(/;

function pyParams(signature: string): string[] {
  return signature
    .split(",")
    .map((p) => p.split(/[:=]/)[0]?.replace(/^\*+/, "").trim() ?? "")
    .filter((p) => p && p !== "self" && p !== "ctx" && p !== "context");
}

function pySinkLine(line: string, params: readonly string[]): boolean {
  const names = params.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  if (!names) return false;
  const arg = String.raw`[^)\n]*\b(?:${names})\b`;
  return (
    new RegExp(String.raw`\bopen\s*\(${arg}`).test(line) ||
    new RegExp(String.raw`\bPath\s*\(${arg}[^)\n]*\)\s*\.(?:read_text|read_bytes|write_text|write_bytes|open|unlink)\b`).test(line) ||
    new RegExp(String.raw`\b(?:os\.remove|os\.unlink|shutil\.rmtree|shutil\.copy\w*)\s*\(${arg}`).test(line)
  );
}

function scanPythonFile(file: ScannedFile, out: Finding[]): void {
  const lines = file.lines;
  for (let i = 0; i < lines.length; i++) {
    if (!PY_TOOL_DECORATOR.test(lines[i] ?? "")) continue;
    let d = i + 1;
    while (d < lines.length && /^\s*@/.test(lines[d] ?? "")) d++;
    const def = PY_DEF.exec(lines[d] ?? "");
    if (!def) continue;
    const indent = def[1]?.length ?? 0;
    const params = pyParams(def[2] ?? "");
    const body: number[] = [];
    for (let j = d + 1; j < lines.length; j++) {
      const text = lines[j] ?? "";
      if (text.trim() === "") continue;
      if ((/^\s*/.exec(text)?.[0].length ?? 0) <= indent) break;
      body.push(j);
    }
    if (body.some((j) => PY_GUARD.test(lines[j] ?? ""))) continue;
    for (const j of body) {
      const text = lines[j] ?? "";
      if (text.trim().startsWith("#") || !pySinkLine(text, params)) continue;
      out.push(
        createFinding(vdMcp006McpPathTraversal, {
          file: file.path,
          line: j + 1,
          snippet: text.trim(),
          why: WHY,
          remediation:
            "Resolve the path under a fixed root and refuse anything outside it, e.g. `target = (ROOT / name).resolve(); if not target.is_relative_to(ROOT): raise ValueError()`.",
        }),
      );
    }
  }
}

export const vdMcp006McpPathTraversal: Rule = {
  id: "VD-MCP-006",
  title: "MCP tool passes a model-supplied path to the filesystem without a containment check",
  severity: "high",
  category: "mcp-supply-chain",
  modes: ["mcp"],
  fileTags: ["js-ts", "python"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    for (const file of ctx.files) {
      if (file.tags.has("js-ts")) scanJsTsFile(file, findings);
      else if (file.tags.has("python")) scanPythonFile(file, findings);
    }
    return findings;
  },
};
