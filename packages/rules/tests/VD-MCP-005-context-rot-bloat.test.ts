import { describe, expect, it } from "vitest";
import { analyzeContextRot, vdMcp005ContextRotBloat } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

function makeBloatedServer(toolCount: number, descPaddingLen = 200): string {
  const pad = "x".repeat(descPaddingLen);
  const tools = Array.from({ length: toolCount }, (_, i) =>
    [
      "server.tool(",
      `  "tool_${i + 1}",`,
      `  "Detailed description for tool ${i + 1}: ${pad}",`,
      `  { query: { type: "string", description: "Input parameter for tool ${i + 1}: ${pad}" } },`,
      "  async () => ({ content: [] }),",
      ");",
    ].join("\n"),
  );
  return ['import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";', ...tools].join("\n");
}

describe("VD-MCP-005 context-rot-bloat", () => {
  it("flags MCP servers exceeding 15 tools or 2500 estimated schema tokens with medium severity", () => {
    const manyTools = makeFile("mcp-server/many.ts", makeBloatedServer(16, 40));
    const manyFindings = vdMcp005ContextRotBloat.run(makeCtx([manyTools]));
    expect(manyFindings).toHaveLength(1);
    expect(manyFindings[0]?.ruleId).toBe("VD-MCP-005");
    expect(manyFindings[0]?.severity).toBe("medium");
    expect(manyFindings[0]?.meta?.["toolCount"]).toBe(16);

    const tokenHeavy = makeFile("mcp-server/heavy.ts", makeBloatedServer(10, 460));
    const tokenFindings = vdMcp005ContextRotBloat.run(makeCtx([tokenHeavy]));
    expect(tokenFindings).toHaveLength(1);
    expect(tokenFindings[0]?.ruleId).toBe("VD-MCP-005");
    expect(tokenFindings[0]?.severity).toBe("medium");
    expect(tokenFindings[0]?.meta?.["toolCount"]).toBe(10);
    expect(Number(tokenFindings[0]?.meta?.["estimatedTokens"])).toBeGreaterThan(2500);
  });

  it("escalates severity to high when estimated schema tokens exceed 6000 and handles Python FastMCP servers", () => {
    const hugeJs = makeFile("mcp-server/huge.ts", makeBloatedServer(25, 450));
    const pyTools = Array.from({ length: 17 }, (_, i) =>
      `@mcp.tool()\ndef py_tool_${i}(q: str) -> str:\n    """${"Verbose description. ".repeat(10)}"""\n    return q`,
    ).join("\n");
    const hugePy = makeFile("mcp_server/server.py", `from mcp.server.fastmcp import FastMCP\n${pyTools}\n`);

    const findings = vdMcp005ContextRotBloat.run(makeCtx([hugeJs, hugePy]));
    expect(findings).toHaveLength(2);
    expect(findings[0]?.severity).toBe("high");
    expect(Number(findings[0]?.meta?.["estimatedTokens"])).toBeGreaterThan(6000);
    expect(findings[1]?.meta?.["toolCount"]).toBe(17);

    const report = analyzeContextRot([hugeJs, hugePy]);
    expect(report.serverCount).toBe(2);
    expect(report.totalTools).toBe(42);
    expect(report.status).toBe("bloated");
  });

  it("does not flag lean MCP servers within tool and token budgets", () => {
    const lean = makeFile("mcp-server/lean.ts", makeBloatedServer(3, 40));
    const findings = vdMcp005ContextRotBloat.run(makeCtx([lean]));
    expect(findings).toEqual([]);

    const report = analyzeContextRot([lean]);
    expect(report.serverCount).toBe(1);
    expect(report.totalTools).toBe(3);
    expect(report.status).toBe("lean");
  });

  it("does not flag non-MCP source files or client mcp.json files without inline tool schemas", () => {
    const appCode = makeFile(
      "src/app/helpers.ts",
      Array.from({ length: 20 }, (_, i) => `export const helper_${i} = (x: string) => x.trim();`).join("\n"),
    );
    const clientMcpJson = makeFile(
      ".cursor/mcp.json",
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
        },
      }),
    );

    const findings = vdMcp005ContextRotBloat.run(makeCtx([appCode, clientMcpJson]));
    expect(findings).toEqual([]);
  });
});
