import type {
  ContextRotReport,
  ContextRotServerEntry,
  ContextRotStatus,
  ScannedFile,
} from "@vetdock/core";
import { getCalleeName, getPropertyKeyName, isAstNode, staticStringValue, walkAst, type AstNode } from "../utils/ast.js";

const TOKENS_PER_CHAR_DIVISOR = 3.8;

/** Server-side MCP SDK entry points. Client imports (`@modelcontextprotocol/sdk/client/…`) do not count. */
const JS_MCP_SERVER_MODULE_RE = /^(?:@modelcontextprotocol\/sdk\/server(?:\/|$)|fastmcp$|mcp-framework$|@modelcontextprotocol\/sdk$)/;
const JS_MCP_SERVER_CLASSES: ReadonlySet<string> = new Set(["McpServer", "FastMCP"]);
/** Official Python SDK server modules or the FastMCP package. */
const PY_MCP_SERVER_IMPORT_RE =
  /^\s*(?:from\s+(?:mcp\.server(?:\.[\w.]+)?|fastmcp(?:\.[\w.]+)?)\s+import\b|import\s+(?:mcp\.server|fastmcp)\b)/m;
const PY_ANY_MCP_IMPORT_RE = /^\s*(?:from\s+mcp(?:\.[\w.]+)?\s+import\b|import\s+mcp\b)/m;
const PY_TOOL_DECORATOR_RE = /^([ \t]*)@[\w.]+\.tool(?:\(([^)]*)\))?[ \t]*$/gm;

export interface FileContextRotEstimate {
  readonly file: string;
  readonly isMcpServer: boolean;
  readonly toolCount: number;
  readonly schemaChars: number;
  readonly estimatedTokens: number;
  /** 1-indexed line of the first tool registration, when known. */
  readonly firstToolLine?: number;
}

const NOT_MCP = (file: string): FileContextRotEstimate => ({
  file,
  isMcpServer: false,
  toolCount: 0,
  schemaChars: 0,
  estimatedTokens: 0,
});

/**
 * Source text of a schema argument with indentation and line breaks collapsed:
 * the model receives serialized JSON, not the author's formatting.
 */
function astNodeSlice(content: string, node: unknown): string {
  if (!isAstNode(node)) return "";
  const start = node["start"];
  const end = node["end"];
  if (typeof start === "number" && typeof end === "number" && end > start) {
    return content.slice(start, end).replace(/\s+/g, " ");
  }
  return "";
}

function nodeLine(node: AstNode): number | undefined {
  const line = node.loc?.start.line;
  return typeof line === "number" && line >= 1 ? line : undefined;
}

function isFunctionNode(node: unknown): boolean {
  return (
    isAstNode(node) &&
    (node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration")
  );
}

/** An ESM import / CommonJS require of a server SDK module, or `new McpServer(…)` / `new FastMCP(…)`. */
function isJsMcpServerFile(ast: unknown): boolean {
  let detected = false;
  walkAst(ast, (node) => {
    if (detected) return false;
    if (node.type === "ImportDeclaration") {
      const source = staticStringValue(node["source"]);
      if (source !== null && JS_MCP_SERVER_MODULE_RE.test(source)) detected = true;
    } else if (node.type === "CallExpression" && getCalleeName(node["callee"]) === "require") {
      const source = Array.isArray(node["arguments"]) ? staticStringValue(node["arguments"][0]) : null;
      if (source !== null && JS_MCP_SERVER_MODULE_RE.test(source)) detected = true;
    } else if (node.type === "NewExpression") {
      const callee = getCalleeName(node["callee"]);
      if (callee !== null && JS_MCP_SERVER_CLASSES.has(callee)) detected = true;
    }
    return detected ? false : undefined;
  });
  return detected;
}

function estimateJsMcpFile(file: ScannedFile): FileContextRotEstimate {
  const ast = file.getAst();
  if (!ast || !isJsMcpServerFile(ast)) return NOT_MCP(file.path);

  let toolCount = 0;
  let schemaChars = 0;
  let firstToolLine: number | undefined;
  const noteTool = (node: AstNode): void => {
    toolCount += 1;
    firstToolLine ??= nodeLine(node);
  };

  walkAst(ast, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]);
    if (!callee) return;
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

    // server.tool(name, description?, schema?, handler) / server.registerTool(...)
    if (callee.endsWith(".tool") || callee.endsWith(".registerTool")) {
      noteTool(node);
      const schemaArgs = args.filter((arg) => !isFunctionNode(arg));
      for (const arg of schemaArgs) {
        schemaChars += astNodeSlice(file.content, arg).length;
      }
      return;
    }

    // FastMCP: server.addTool({ name, description, parameters, execute })
    if (callee.endsWith(".addTool") && isAstNode(args[0]) && args[0].type === "ObjectExpression") {
      noteTool(node);
      const props = Array.isArray(args[0]["properties"]) ? args[0]["properties"] : [];
      for (const prop of props) {
        if (!isAstNode(prop)) continue;
        const key = getPropertyKeyName(prop);
        if (key === "execute" || key === "handler") continue;
        schemaChars += astNodeSlice(file.content, prop).length;
      }
      return;
    }

    // Low-level SDK: server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...] }))
    if (callee.endsWith(".setRequestHandler")) {
      const firstArg = getCalleeName(args[0]);
      if (firstArg && firstArg.includes("ListToolsRequestSchema") && isAstNode(args[1])) {
        walkAst(args[1], (inner) => {
          if (inner.type === "ObjectProperty" && getPropertyKeyName(inner) === "tools") {
            const val = inner["value"];
            if (isAstNode(val) && val.type === "ArrayExpression" && Array.isArray(val["elements"])) {
              for (const el of val["elements"]) {
                if (isAstNode(el)) {
                  noteTool(el);
                  schemaChars += astNodeSlice(file.content, el).length;
                }
              }
            }
          }
        });
      }
    }
  });

  const estimatedTokens = schemaChars > 0 ? Math.ceil(schemaChars / TOKENS_PER_CHAR_DIVISOR) : 0;
  return {
    file: file.path,
    isMcpServer: true,
    toolCount,
    schemaChars,
    estimatedTokens,
    ...(firstToolLine !== undefined ? { firstToolLine } : {}),
  };
}

/**
 * The parts of a decorated Python tool the SDK turns into its schema: the
 * `def` signature (parameter names / annotations) and the docstring. The
 * function body is never sent to the model and is excluded.
 */
function extractPythonToolSchemaText(lines: readonly string[], defIdx: number): string {
  const first = (lines[defIdx] ?? "").trim();
  if (!/^(?:async\s+)?def\s+/.test(first)) return "";
  const collected: string[] = [];

  let i = defIdx;
  let depth = 0;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? "";
    collected.push(line.trim());
    for (const ch of line) {
      if (ch === "(") depth += 1;
      else if (ch === ")" && depth > 0) depth -= 1;
    }
    if (depth === 0 && line.replace(/#.*$/, "").trim().endsWith(":")) break;
  }

  let j = i + 1;
  while (j < lines.length && (lines[j] ?? "").trim().length === 0) j += 1;
  const docStart = (lines[j] ?? "").trim();
  const quote = docStart.startsWith('"""') ? '"""' : docStart.startsWith("'''") ? "'''" : null;
  if (quote) {
    for (let k = j; k < lines.length; k++) {
      const line = (lines[k] ?? "").trim();
      collected.push(line);
      const closes = k === j ? line.slice(3).includes(quote) : line.includes(quote);
      if (closes) break;
    }
  }
  return collected.join(" ");
}

function estimatePythonMcpFile(file: ScannedFile): FileContextRotEstimate {
  PY_TOOL_DECORATOR_RE.lastIndex = 0;
  const hasToolDecorators = PY_TOOL_DECORATOR_RE.test(file.content);
  const isServer =
    PY_MCP_SERVER_IMPORT_RE.test(file.content) || (hasToolDecorators && PY_ANY_MCP_IMPORT_RE.test(file.content));
  if (!isServer) return NOT_MCP(file.path);

  let toolCount = 0;
  let schemaChars = 0;
  let firstToolLine: number | undefined;

  PY_TOOL_DECORATOR_RE.lastIndex = 0;
  for (let m = PY_TOOL_DECORATOR_RE.exec(file.content); m !== null; m = PY_TOOL_DECORATOR_RE.exec(file.content)) {
    toolCount += 1;
    const decArgs = m[2] ?? "";
    schemaChars += decArgs.length;
    const lineIdx = file.content.slice(0, m.index).split(/\r?\n/).length - 1;
    firstToolLine ??= lineIdx + 1;
    // Skip any stacked decorators until `def` / `async def`
    let defIdx = lineIdx + 1;
    while (defIdx < file.lines.length && (file.lines[defIdx] ?? "").trim().startsWith("@")) {
      defIdx += 1;
    }
    schemaChars += extractPythonToolSchemaText(file.lines, defIdx).length;
  }

  // Handle mcp.add_tool(...) calls if used instead of decorators
  const addToolRe = /\b[\w.]+\.add_tool\s*\(([^)]*)\)/g;
  for (let m = addToolRe.exec(file.content); m !== null; m = addToolRe.exec(file.content)) {
    toolCount += 1;
    schemaChars += (m[1] ?? "").length + 40;
  }

  const estimatedTokens = schemaChars > 0 ? Math.ceil(schemaChars / TOKENS_PER_CHAR_DIVISOR) : 0;
  return {
    file: file.path,
    isMcpServer: true,
    toolCount,
    schemaChars,
    estimatedTokens,
    ...(firstToolLine !== undefined ? { firstToolLine } : {}),
  };
}

function estimateJsonMcpManifest(file: ScannedFile): FileContextRotEstimate {
  if (!file.path.toLowerCase().endsWith(".json")) return NOT_MCP(file.path);

  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return NOT_MCP(file.path);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return NOT_MCP(file.path);

  const rec = parsed as Record<string, unknown>;
  const hasMcpServers = typeof rec["mcpServers"] === "object" && rec["mcpServers"] !== null;
  const toolsList: unknown[] = [];

  if (Array.isArray(rec["tools"])) {
    toolsList.push(...rec["tools"]);
  }
  if (hasMcpServers) {
    for (const srv of Object.values(rec["mcpServers"] as Record<string, unknown>)) {
      if (typeof srv === "object" && srv !== null && Array.isArray((srv as Record<string, unknown>)["tools"])) {
        toolsList.push(...((srv as Record<string, unknown>)["tools"] as unknown[]));
      }
    }
  }

  // A client config (`mcpServers` launch commands only) carries no schemas to measure.
  if (toolsList.length === 0) return NOT_MCP(file.path);

  let schemaChars = 0;
  for (const tool of toolsList) {
    schemaChars += JSON.stringify(tool).length;
  }
  const estimatedTokens = schemaChars > 0 ? Math.ceil(schemaChars / TOKENS_PER_CHAR_DIVISOR) : 0;

  return {
    file: file.path,
    isMcpServer: true,
    toolCount: toolsList.length,
    schemaChars,
    estimatedTokens,
  };
}

export function estimateFileContextRot(file: ScannedFile): FileContextRotEstimate {
  if (file.tags.has("js-ts")) return estimateJsMcpFile(file);
  if (file.tags.has("python")) return estimatePythonMcpFile(file);
  if (file.tags.has("mcp-manifest")) return estimateJsonMcpManifest(file);
  return NOT_MCP(file.path);
}

export function analyzeContextRot(
  files: readonly ScannedFile[],
  thresholdTokens = 2500,
): ContextRotReport {
  const perServer: ContextRotServerEntry[] = [];
  let totalTools = 0;
  let estimatedSchemaTokens = 0;

  for (const file of files) {
    const entry = estimateFileContextRot(file);
    if (!entry.isMcpServer) continue;
    perServer.push({
      file: entry.file,
      toolCount: entry.toolCount,
      estimatedTokens: entry.estimatedTokens,
    });
    totalTools += entry.toolCount;
    estimatedSchemaTokens += entry.estimatedTokens;
  }

  let status: ContextRotStatus = "lean";
  if (estimatedSchemaTokens > thresholdTokens || totalTools > 15) {
    status = "bloated";
  } else if (estimatedSchemaTokens > thresholdTokens * 0.6) {
    status = "moderate";
  }

  return {
    serverCount: perServer.length,
    totalTools,
    estimatedSchemaTokens,
    status,
    perServer,
  };
}

export { staticStringValue, type AstNode };
