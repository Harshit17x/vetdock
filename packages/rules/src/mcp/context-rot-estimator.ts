import type {
  ContextRotReport,
  ContextRotServerEntry,
  ContextRotStatus,
  ScannedFile,
} from "@vetdock/core";
import { isTestOrFixturePath } from "../utils/paths.js";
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

/**
 * @param requireServerSignal - false for sibling files of a confirmed server
 *   package (`src/tools/search.ts` exporting `registerSearch(server)`): those
 *   register tools on a server passed in, so they never import the SDK server.
 *   Only unambiguous registrations count there (`.tool("name", …)`, `.registerTool("name", …)`, `.addTool({…})`).
 */
function estimateJsMcpFile(file: ScannedFile, requireServerSignal = true): FileContextRotEstimate {
  const ast = file.getAst();
  if (!ast) return NOT_MCP(file.path);
  const confirmedServer = isJsMcpServerFile(ast);
  if (requireServerSignal && !confirmedServer) return NOT_MCP(file.path);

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
      if (!confirmedServer && staticStringValue(args[0]) === null) return;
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
    if (confirmedServer && callee.endsWith(".setRequestHandler")) {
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

  if (!confirmedServer && toolCount === 0) return NOT_MCP(file.path);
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
  // Framework and SDK sources show `@mcp.tool()` usage inside docstrings; those register nothing.
  const docstrings = [...file.content.matchAll(/("""|''')[\s\S]*?\1/g)].map((d) => [d.index ?? 0, (d.index ?? 0) + d[0].length] as const);
  const inDocstring = (idx: number): boolean => docstrings.some(([a, b]) => idx > a && idx < b);

  PY_TOOL_DECORATOR_RE.lastIndex = 0;
  for (let m = PY_TOOL_DECORATOR_RE.exec(file.content); m !== null; m = PY_TOOL_DECORATOR_RE.exec(file.content)) {
    if (inDocstring(m.index)) continue;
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
  const addToolRe = /\b([\w.]+)\.add_tool\s*\(([^)]*)\)/g;
  for (let m = addToolRe.exec(file.content); m !== null; m = addToolRe.exec(file.content)) {
    // `self._tool_manager.add_tool(...)` is the framework's own plumbing, not a registered tool.
    if (inDocstring(m.index) || /(?:^|\.)(?:self|cls)\b|manager/i.test(m[1] ?? "")) continue;
    toolCount += 1;
    schemaChars += (m[2] ?? "").length + 40;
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

/** One MCP server: every tool registered across the files of one package. */
export interface McpServerContextRotEstimate {
  /** Package directory (`""` for the repository root); a manifest's own path for manifest servers. */
  readonly packageRoot: string;
  /** File registering the most tools: where findings point. */
  readonly file: string;
  readonly files: readonly string[];
  readonly toolCount: number;
  readonly estimatedTokens: number;
  readonly firstToolLine?: number;
}

const PACKAGE_MANIFEST_RE = /(?:^|\/)(?:package\.json|pyproject\.toml|setup\.py|setup\.cfg)$/;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;

function dirOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}

/**
 * Server grouping key: nearest package directory plus language (a JS server and
 * a Python server in one package are separate processes). Without any package
 * manifest above the file, falls back to its top-level directory.
 */
const EXAMPLE_DIR_RE = /(?:^|\/)(?:examples?|samples?|snippets|demos?|docs(?:_src)?|conformance|benchmarks?|playground)\//i;

const BUILD_DIR_RE = /(?:^|\/)(?:dist|build)\//;
const OWN_SERVER_RE = /\b(?:FastMCP|MCPServer|McpServer|Server)\s*\(\s*(?:["'`]|\{\s*name\s*:)/;

function serverKeyOf(file: ScannedFile, roots: ReadonlySet<string>): string {
  const path = file.path.replace(/\\/g, "/");
  const lang = file.tags.has("python") ? "py" : "js";
  // Example folders hold many small, independent servers: measure each folder on its own
  // unless it has its own package manifest.
  if (EXAMPLE_DIR_RE.test(path)) {
    // An example file that constructs its own server is its own server, even inside a package of examples.
    if (OWN_SERVER_RE.test(file.content)) return `${path}\0${lang}`;
    const own = dirOf(path);
    for (let dir = own; dir !== "" && EXAMPLE_DIR_RE.test(`${dir}/`); dir = dirOf(dir)) {
      if (roots.has(dir)) return `${dir}\0${lang}`;
    }
    return `${path}\0${lang}`;
  }
  for (let dir = dirOf(path); dir !== ""; dir = dirOf(dir)) {
    if (roots.has(dir)) return `${dir}\0${lang}`;
  }
  if (roots.has("")) return `\0${lang}`;
  const cut = path.indexOf("/");
  return `${cut === -1 ? "" : path.slice(0, cut)}\0${lang}`;
}

/**
 * Groups tool registrations into servers by package (nearest `package.json` /
 * `pyproject.toml` / `setup.py`), so a server whose tools live in
 * `src/tools/*.ts` is measured as one server and a monorepo of small servers is
 * not summed into one. Tests (which build throwaway servers) and `.d.ts` files
 * are ignored; each tool manifest is its own server.
 */
export function estimateMcpServers(files: readonly ScannedFile[]): McpServerContextRotEstimate[] {
  const roots = new Set<string>();
  for (const file of files) {
    const posix = file.path.replace(/\\/g, "/");
    if (PACKAGE_MANIFEST_RE.test(posix)) roots.add(dirOf(posix));
  }
  const candidates = files.filter((f) => !isTestOrFixturePath(f.path) && !DECLARATION_FILE_RE.test(f.path));

  const byPackage = new Map<string, FileContextRotEstimate[]>();
  const manifests: FileContextRotEstimate[] = [];
  for (const file of candidates) {
    const estimate = estimateFileContextRot(file);
    if (!estimate.isMcpServer) continue;
    if (!file.tags.has("js-ts") && !file.tags.has("python")) {
      if (estimate.toolCount > 0) manifests.push(estimate);
      continue;
    }
    const key = serverKeyOf(file, roots);
    const group = byPackage.get(key);
    if (group) group.push(estimate);
    else byPackage.set(key, [estimate]);
  }

  // A package that ships both `src/` and `dist/` holds one server twice: measure the source copy.
  for (const [key, group] of byPackage) {
    const source = group.filter((e) => !BUILD_DIR_RE.test(e.file));
    if (source.some((e) => e.toolCount > 0)) byPackage.set(key, source);
  }

  // Sibling files of a confirmed server package may register tools on a server passed in.
  for (const file of candidates) {
    if (!file.tags.has("js-ts")) continue;
    const group = byPackage.get(serverKeyOf(file, roots));
    if (!group || group.some((e) => e.file === file.path)) continue;
    if (BUILD_DIR_RE.test(file.path) && group.some((e) => !BUILD_DIR_RE.test(e.file))) continue;
    const sibling = estimateJsMcpFile(file, false);
    if (sibling.isMcpServer && sibling.toolCount > 0) group.push(sibling);
  }

  const toServer = (packageRoot: string, group: readonly FileContextRotEstimate[]): McpServerContextRotEstimate => {
    const main = group.reduce((a, b) => (b.toolCount > a.toolCount ? b : a));
    return {
      packageRoot,
      file: main.file,
      files: group.map((e) => e.file).sort(),
      toolCount: group.reduce((n, e) => n + e.toolCount, 0),
      estimatedTokens: group.reduce((n, e) => n + e.estimatedTokens, 0),
      ...(main.firstToolLine !== undefined ? { firstToolLine: main.firstToolLine } : {}),
    };
  };

  const contentOf = new Map(candidates.map((f) => [f.path, f.content]));
  const servers: McpServerContextRotEstimate[] = [];
  for (const [key, group] of byPackage) {
    const withTools = group.filter((e) => e.toolCount > 0);
    if (withTools.length === 0) continue;
    const root = key.slice(0, key.indexOf("\0"));
    // Several files that each construct their own server are several servers, not one.
    const own = withTools.filter((e) => OWN_SERVER_RE.test(contentOf.get(e.file) ?? ""));
    if (own.length >= 2) {
      const rest = withTools.filter((e) => !own.includes(e));
      for (const e of own) servers.push(toServer(root, [e]));
      if (rest.length > 0) servers.push(toServer(root, rest));
      continue;
    }
    servers.push(toServer(root, withTools));
  }
  for (const m of manifests) servers.push(toServer(m.file, [m]));
  return servers.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

export function analyzeContextRot(
  files: readonly ScannedFile[],
  thresholdTokens = 2500,
): ContextRotReport {
  const perServer: ContextRotServerEntry[] = [];
  let totalTools = 0;
  let estimatedSchemaTokens = 0;
  let largestTokens = 0;
  let largestTools = 0;

  for (const server of estimateMcpServers(files)) {
    perServer.push({ file: server.file, toolCount: server.toolCount, estimatedTokens: server.estimatedTokens });
    totalTools += server.toolCount;
    estimatedSchemaTokens += server.estimatedTokens;
    largestTokens = Math.max(largestTokens, server.estimatedTokens);
    largestTools = Math.max(largestTools, server.toolCount);
  }

  // Each server's schemas are loaded into the agent's context separately, so the
  // status reflects the heaviest server: a monorepo of ten lean servers is not bloated.
  let status: ContextRotStatus = "lean";
  if (largestTokens > thresholdTokens || largestTools > 15) {
    status = "bloated";
  } else if (largestTokens > thresholdTokens * 0.6) {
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
