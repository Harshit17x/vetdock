import { describe, expect, it } from "vitest";
import { MCP_RULES, vdMcp006McpPathTraversal } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-MCP-006 mcp-path-traversal", () => {
  it("flags a server.tool handler that reads a model-supplied path", () => {
    const js = makeFile(
      "mcp-server/files.ts",
      [
        'import { readFile } from "node:fs/promises";',
        'import { z } from "zod";',
        'server.tool("read_file", { path: z.string() }, async ({ path }) => {',
        '  const text = await readFile(path, "utf8");',
        '  return { content: [{ type: "text", text }] };',
        "});",
      ].join("\n"),
    );

    const findings = vdMcp006McpPathTraversal.run(makeCtx([js]));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "VD-MCP-006", line: 4 });
  });

  it("flags a CallTool request handler that joins the argument onto a root and writes it", () => {
    const js = makeFile(
      "mcp-server/workspace.js",
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "server.setRequestHandler(CallToolRequestSchema, async (request) => {",
        "  const { filename, content } = request.params.arguments;",
        "  const target = path.join(WORKSPACE_ROOT, filename);",
        "  fs.writeFileSync(target, content);",
        "  return { content: [] };",
        "});",
      ].join("\n"),
    );

    const findings = vdMcp006McpPathTraversal.run(makeCtx([js]));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(6);
  });

  it("flags Python tool functions that open or read a parameter path", () => {
    const py = makeFile(
      "mcp_server/server.py",
      [
        "from pathlib import Path",
        "from mcp.server.fastmcp import FastMCP",
        'mcp = FastMCP("files")',
        "",
        "@mcp.tool()",
        "def read_note(filename: str) -> str:",
        "    return Path(NOTES_DIR, filename).read_text()",
        "",
        "@mcp.tool()",
        "def append_log(path: str, line: str) -> None:",
        '    with open(path, "a") as handle:',
        "        handle.write(line)",
      ].join("\n"),
    );

    const findings = vdMcp006McpPathTraversal.run(makeCtx([py]));
    expect(findings.map((f) => f.line)).toEqual([7, 11]);
  });

  it("allows handlers that resolve the path and check containment", () => {
    const js = makeFile(
      "mcp-server/safe.ts",
      [
        'import { readFile } from "node:fs/promises";',
        'import path from "node:path";',
        'server.tool("read_file", { path: z.string() }, async ({ path: requested }) => {',
        "  const full = path.resolve(ROOT, requested);",
        "  if (!full.startsWith(ROOT + path.sep)) throw new Error('outside root');",
        '  return { content: [{ type: "text", text: await readFile(full, "utf8") }] };',
        "});",
        'server.registerTool("write_file", {}, async (args) => {',
        "  const target = path.join(ROOT, args.filename);",
        "  if (!isWithinRoot(ROOT, target)) throw new Error('outside root');",
        "  await writeFile(target, args.content);",
        "});",
      ].join("\n"),
    );
    const py = makeFile(
      "mcp_server/safe.py",
      [
        "@mcp.tool()",
        "def read_note(filename: str) -> str:",
        "    target = (NOTES_DIR / filename).resolve()",
        "    if not target.is_relative_to(NOTES_DIR):",
        '        raise ValueError("outside notes")',
        "    return target.read_text()",
      ].join("\n"),
    );

    expect(vdMcp006McpPathTraversal.run(makeCtx([js, py]))).toEqual([]);
  });

  it("ignores fixed paths and ordinary helpers outside tool handlers", () => {
    const js = makeFile(
      "mcp-server/config.ts",
      [
        'import { readFileSync } from "node:fs";',
        "export function loadConfig(file) {",
        '  return JSON.parse(readFileSync(file, "utf8"));',
        "}",
        'server.tool("version", {}, async () => {',
        '  const pkg = readFileSync(new URL("./package.json", import.meta.url), "utf8");',
        '  return { content: [{ type: "text", text: pkg }] };',
        "});",
      ].join("\n"),
    );
    const py = makeFile(
      "mcp_server/helpers.py",
      [
        "def load(path):",
        "    return open(path).read()",
        "",
        "@mcp.tool()",
        "def version() -> str:",
        '    return open("VERSION").read()',
      ].join("\n"),
    );

    expect(vdMcp006McpPathTraversal.run(makeCtx([js, py]))).toEqual([]);
  });

  it("is registered in MCP_RULES", () => {
    expect(MCP_RULES).toContain(vdMcp006McpPathTraversal);
  });
});
