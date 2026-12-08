import type {
  ContextRotReport,
  ContextRotServerEntry,
  ContextRotStatus,
  ScannedFile,
} from "@vetdock/core";
import { getCalleeName, getPropertyKeyName, isAstNode, staticStringValue, walkAst, type AstNode } from "../utils/ast.js";

const TOKENS_PER_CHAR_DIVISOR = 3.8;

const JS_MCP_IMPORT_RE = /(?:@modelcontextprotocol\/sdk|fastmcp|mcp\/server)/i;
const PY_MCP_IMPORT_RE =
  /^\s*(?:from\s+(?:mcp(?:\.[\w.]+)?|fastmcp)\s+import\b|import\s+(?:mcp(?:\.[\w.]+)?|fastmcp)\b)/m;
const PY_TOOL_DECORATOR_RE = /^([ \t]*)@[\w.]+\.tool(?:\(([^)]*)\))?[ \t]*$/gm;

export interface FileContextRotEstimate {
  readonly file: string;
  readonly isMcpServer: boolean;
  readonly toolCount: number;
  readonly schemaChars: number;
  readonly estimatedTokens: number;
}

function astNodeSlice(content: string, node: unknown): string {
  if (!isAstNode(node)) return "";
  const start = node["start"];
  const end = node["end"];
  if (typeof start === "number" && typeof end === "number" && end > start) {
    return content.slice(start, end);
  }
  return "";
}

function isFunctionNode(node: unknown): boolean {
  return (
    isAstNode(node) &&
    (node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration")
  );
}

function isJsMcpServerFile(file: ScannedFile, ast: unknown): boolean {
  if (JS_MCP_IMPORT_RE.test(file.content)) return true;
  let detected = false;
  walkAst(ast, (node) => {
    if (detected) return false;
    if (node.type === "NewExpression") {
      const callee = getCalleeName(node["callee"]);
      if (callee === "McpServer" || callee === "Server" || callee === "FastMCP") {
        // Require MCP-style object/tool registration if not explicitly imported.
        if (callee === "McpServer" || callee === "FastMCP") {
          detected = true;
          return false;
        }
      }
    }
  });
  return detected;
}

function estimateJsMcpFile(file: ScannedFile): FileContextRotEstimate {
  const ast = file.getAst();
  if (!ast || !isJsMcpServerFile(file, ast)) {
    return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
  }

  let toolCount = 0;
  let schemaChars = 0;

  walkAst(ast, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]);
    if (!callee) return;
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

    // server.tool(name, description?, schema?, handler) / server.registerTool(...)
    if (callee.endsWith(".tool") || callee.endsWith(".registerTool")) {
      toolCount += 1;
      const schemaArgs = args.filter((arg) => !isFunctionNode(arg));
      for (const arg of schemaArgs) {
        schemaChars += astNodeSlice(file.content, arg).length;
      }
      return;
    }

    // FastMCP: server.addTool({ name, description, parameters, execute })
    if (callee.endsWith(".addTool") && isAstNode(args[0]) && args[0].type === "ObjectExpression") {
      toolCount += 1;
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
                  toolCount += 1;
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
  return { file: file.path, isMcpServer: true, toolCount, schemaChars, estimatedTokens };
}

function extractPythonFunctionBlock(lines: readonly string[], startLineIdx: number): string {
  const collected: string[] = [];
  let inDocstring = false;
  let quoteToken = "";

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (i === startLineIdx && !/^(?:async\s+)?def\s+/.test(trimmed)) break;
    collected.push(line);

    if (trimmed.includes('"""') || trimmed.includes("'''")) {
      const token = trimmed.includes('"""') ? '"""' : "'''";
      const occurrences = trimmed.split(token).length - 1;
      if (!inDocstring && occurrences === 1) {
        inDocstring = true;
        quoteToken = token;
      } else if (inDocstring && token === quoteToken && occurrences >= 1) {
        break;
      } else if (!inDocstring && occurrences >= 2) {
        break;
      }
    } else if (i > startLineIdx && !inDocstring && !/^\s/.test(line) && trimmed.length > 0) {
      break;
    }
  }

  return collected.join("\n");
}

function estimatePythonMcpFile(file: ScannedFile): FileContextRotEstimate {
  if (!PY_MCP_IMPORT_RE.test(file.content)) {
    return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
  }

  let toolCount = 0;
  let schemaChars = 0;

  PY_TOOL_DECORATOR_RE.lastIndex = 0;
  for (let m = PY_TOOL_DECORATOR_RE.exec(file.content); m !== null; m = PY_TOOL_DECORATOR_RE.exec(file.content)) {
    toolCount += 1;
    const decArgs = m[2] ?? "";
    schemaChars += decArgs.length;
    const lineIdx = file.content.slice(0, m.index).split(/\r?\n/).length - 1;
    // Skip any stacked decorators until `def` / `async def`
    let defIdx = lineIdx + 1;
    while (defIdx < file.lines.length && (file.lines[defIdx] ?? "").trim().startsWith("@")) {
      defIdx += 1;
    }
    schemaChars += extractPythonFunctionBlock(file.lines, defIdx).length;
  }

  // Handle mcp.add_tool(...) calls if used instead of decorators
  const addToolRe = /\b[\w.]+\.add_tool\s*\(([^)]*)\)/g;
  for (let m = addToolRe.exec(file.content); m !== null; m = addToolRe.exec(file.content)) {
    toolCount += 1;
    schemaChars += (m[1] ?? "").length + 40;
  }

  const estimatedTokens = schemaChars > 0 ? Math.ceil(schemaChars / TOKENS_PER_CHAR_DIVISOR) : 0;
  return { file: file.path, isMcpServer: true, toolCount, schemaChars, estimatedTokens };
}

function estimateJsonMcpManifest(file: ScannedFile): FileContextRotEstimate {
  if (!file.path.toLowerCase().endsWith(".json")) {
    return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
  }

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

  if (!hasMcpServers && toolsList.length === 0) {
    return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
  }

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
  return { file: file.path, isMcpServer: false, toolCount: 0, schemaChars: 0, estimatedTokens: 0 };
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
