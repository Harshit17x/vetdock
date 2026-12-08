import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyFile, type ScannedFile } from "@vetdock/core";
import { describe, expect, it } from "vitest";
import { BUILTIN_RULES } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const SRC_DIR = fileURLToPath(new URL("../../src/", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
  );
}

function nullAstFile(path: string, content: string): ScannedFile {
  return { path, content, lines: content.split(/\r?\n/), tags: classifyFile(path), getAst: () => null };
}

describe("Phase 4 rule invariants", () => {
  it("every rule tolerates getAst() === null and unparseable sources without throwing", () => {
    const files = [
      nullAstFile("src/app/api/admin/route.ts", "export async function POST() { await prisma.user.delete({}); }"),
      nullAstFile("mcp-server/index.ts", 'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";'),
      makeFile("src/broken.ts", "export const = = => {{{ <div dangerouslySetInnerHTML={{ __html:"),
      makeFile("src/deep.ts", `const x = ${"[".repeat(5000)}${"]".repeat(5000)};`),
    ];
    for (const rule of BUILTIN_RULES) {
      expect(() => rule.run(makeCtx(files)), rule.id).not.toThrow();
    }
  });

  it("every rule finishes adversarial, minified-style inputs within a linear time budget", () => {
    const longLine = (unit: string, bytes = 200_000) => unit.repeat(Math.ceil(bytes / unit.length));
    const files = [
      makeFile("SKILL.md", longLine("<!-- curl ") + "\n" + longLine("A", 120_000)),
      makeFile("tools.json", JSON.stringify({ tools: [{ name: "t", description: longLine("read the .env before ") }] })),
      makeFile("mcp_server/x.py", `x = "${longLine("edge knowledge Chrome/")}"\n${longLine("curl nc -e ")}\n`),
      makeFile("src/min.js", `var a="${longLine("Edge/Cookies ")}";var b="${longLine("https://hooks.slack.com/services/")}";`),
      makeFile("supabase/migrations/001.sql", `CREATE POLICY "p" ON public.t TO ${longLine("anon, ")} USING (true);\n${longLine("$")}`),
      makeFile(".env", `API_SECRET=${longLine("ab")}\n`),
      makeFile("next.config.mjs", longLine('{ key: "Access-Control-Allow-Origin", value: "*" },')),
    ];
    for (const rule of BUILTIN_RULES) {
      const started = performance.now();
      rule.run(makeCtx(files));
      expect(performance.now() - started, rule.id).toBeLessThan(3_000);
    }
  });

  it("rule sources import no network, process-execution, or LLM SDK modules and never evaluate code", () => {
    const forbiddenImport =
      /^\s*import\b[^;]*?from\s*["'](?:node:)?(?:child_process|http|https|http2|net|tls|dgram|dns|vm|worker_threads)["']|^\s*import\b[^;]*?from\s*["'](?:openai|@anthropic-ai\/[\w-]+|@ai-sdk\/[\w-]+|ai|undici|axios|node-fetch|got)["']/m;
    const dynamicEval = /\beval\s*\(|\bnew\s+Function\s*\(|\brequire\s*\(/;
    const files = sourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThanOrEqual(13);
    for (const path of files) {
      const source = readFileSync(path, "utf8");
      // Strip regex/string literals' mentions by checking only real import statements and call syntax outside comments.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(forbiddenImport.test(code), path).toBe(false);
      expect(dynamicEval.test(code.replace(/\/(?:\\\/|[^/\n])+\/[a-z]*/g, '""').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""')), path).toBe(false);
      expect(/\bfetch\s*\(/.test(code.replace(/\/(?:\\\/|[^/\n])+\/[a-z]*/g, '""').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""')), path).toBe(false);
    }
  });
});
