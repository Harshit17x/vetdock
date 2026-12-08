import { describe, expect, it } from "vitest";
import { analyzeContextRot, estimateFileContextRot, vdMcp005ContextRotBloat } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const run = (...files: ReturnType<typeof makeFile>[]) => vdMcp005ContextRotBloat.run(makeCtx(files));

describe("VD-MCP-005 Phase 4 regressions", () => {
  describe("only real MCP servers are measured", () => {
    it("does not treat non-MCP agents, MCP clients, or comment mentions as servers", () => {
      const agentTools = Array.from({ length: 20 }, (_, i) => `agent.tool("t${i}", "${"desc ".repeat(80)}", async () => 1);`);
      const files = [
        makeFile("src/agent.ts", ["// see packages/mcp/server for the real server", ...agentTools].join("\n")),
        makeFile(
          "src/mcp-client.ts",
          'import { Client } from "@modelcontextprotocol/sdk/client/index.js";\nawait client.callTool({ name: "x" });',
        ),
        makeFile("client.py", "from mcp import ClientSession, StdioServerParameters\n"),
        makeFile(".cursor/mcp.json", JSON.stringify({ mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"] } } })),
      ];
      expect(run(...files)).toEqual([]);
      expect(analyzeContextRot(files).serverCount).toBe(0);
    });

    it("excludes Python function bodies from the schema token estimate", () => {
      const body = Array.from({ length: 300 }, (_, i) => `    value_${i} = compute_${i}(q)  # long implementation detail`).join("\n");
      const tools = Array.from(
        { length: 3 },
        (_, i) => `@mcp.tool()\ndef tool_${i}(q: str) -> str:\n    """Short description."""\n${body}\n    return q`,
      ).join("\n\n");
      const server = makeFile("server.py", `from mcp.server.fastmcp import FastMCP\nmcp = FastMCP("x")\n${tools}\n`);
      const estimate = estimateFileContextRot(server);
      expect(estimate.isMcpServer).toBe(true);
      expect(estimate.toolCount).toBe(3);
      expect(estimate.estimatedTokens).toBeLessThan(100);
      expect(run(server)).toEqual([]);
    });

    it("collapses indentation so formatting alone does not inflate token counts", () => {
      const compact = makeFile(
        "a/server.ts",
        'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";\nserver.tool("t", "Search docs.", { q: { type: "string" } }, async () => ({ content: [] }));',
      );
      const indented = makeFile(
        "b/server.ts",
        [
          'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
          "server.tool(",
          '                    "t",',
          '                    "Search docs.",',
          "                    {",
          '                                        q: { type: "string" },',
          "                    },",
          "                    async () => ({ content: [] }),",
          ");",
        ].join("\n"),
      );
      expect(estimateFileContextRot(indented).estimatedTokens).toBe(estimateFileContextRot(compact).estimatedTokens);
    });
  });

  describe("detections", () => {
    it("flags a FastMCP server (no SDK import) at its first tool registration line", () => {
      const tools = Array.from(
        { length: 16 },
        (_, i) => `server.addTool({ name: "t${i}", description: "Tool ${i}", parameters: z.object({}), execute: async () => "" });`,
      );
      const file = makeFile("src/server.ts", ['import { z } from "zod";', "const server = new FastMCP({ name: \"x\" });", ...tools].join("\n"));
      const findings = run(file);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.line).toBe(3);
      expect(findings[0]?.meta?.["toolCount"]).toBe(16);
    });

    it("flags Python servers whose docstrings exceed the token budget", () => {
      const tools = Array.from(
        { length: 6 },
        (_, i) => `@mcp.tool()\ndef tool_${i}(q: str) -> str:\n    """${"Detailed guidance for the model. ".repeat(60)}"""\n    return q`,
      ).join("\n");
      const server = makeFile("server.py", `import fastmcp\nmcp = fastmcp.FastMCP("x")\n${tools}\n`);
      const findings = run(server);
      expect(findings).toHaveLength(1);
      expect(Number(findings[0]?.meta?.["estimatedTokens"])).toBeGreaterThan(2500);
    });
  });
});
