import { describe, expect, it } from "vitest";
import { classifyFile } from "../src/index.js";

describe("classifyFile", () => {
  it("tags environment files with env and any", () => {
    expect(classifyFile(".env")).toEqual(new Set(["env", "any"]));
    expect(classifyFile("apps/web/.env.local")).toEqual(new Set(["env", "any"]));
    expect(classifyFile(".env.production")).toEqual(new Set(["env", "any"]));
  });

  it("tags all JS/TS extensions including Windows separators", () => {
    for (const filePath of [
      "src/app/api/users/route.ts",
      "src/components/Card.tsx",
      "src/index.js",
      "src/App.jsx",
      "scripts/build.mjs",
      "scripts/legacy.cjs",
      "src/worker.mts",
      "src/plugin.cts",
      "src\\nested\\Handler.TS",
    ]) {
      const tags = classifyFile(filePath);
      expect(tags.has("js-ts")).toBe(true);
      expect(tags.has("any")).toBe(true);
    }
  });

  it("tags SQL and Python files case-insensitively", () => {
    expect(classifyFile("supabase/migrations/001_init.sql")).toEqual(new Set(["sql", "any"]));
    expect(classifyFile("db/QUERY.SQL")).toEqual(new Set(["sql", "any"]));
    expect(classifyFile("mcp_server/main.py")).toEqual(new Set(["python", "any"]));
    expect(classifyFile("tools/HELPER.PY")).toEqual(new Set(["python", "any"]));
  });

  it("tags agent instruction and skill markdown files case-insensitively", () => {
    for (const filePath of [
      "SKILL.md",
      "skills/scanner/skill.md",
      "CLAUDE.md",
      "AGENTS.md",
      ".cursorrules",
      ".windsurfrules",
      ".github/copilot-instructions.md",
      "docs/COPILOT-INSTRUCTIONS.MD",
    ]) {
      expect(classifyFile(filePath)).toEqual(new Set(["skill-md", "any"]));
    }
  });

  it("does not misclassify ordinary markdown files as skill-md", () => {
    expect(classifyFile("README.md")).toEqual(new Set(["any"]));
    expect(classifyFile("docs/my-skill.md")).toEqual(new Set(["any"]));
    expect(classifyFile("docs/claude-notes.md")).toEqual(new Set(["any"]));
  });

  it("tags MCP manifests with both mcp-manifest and config", () => {
    for (const filePath of [
      "mcp.json",
      ".mcp.json",
      "mcp-config.json",
      "tools.json",
      ".cursor/mcp.json",
      "Library/Application Support/Claude/claude_desktop_config.json",
    ]) {
      expect(classifyFile(filePath)).toEqual(new Set(["mcp-manifest", "config", "any"]));
    }
  });

  it("tags config files without over-tagging them as mcp-manifest", () => {
    expect(classifyFile("package.json")).toEqual(new Set(["config", "any"]));
    expect(classifyFile("docker-compose.yml")).toEqual(new Set(["config", "any"]));
    expect(classifyFile("config/settings.yaml")).toEqual(new Set(["config", "any"]));
    expect(classifyFile("pyproject.toml")).toEqual(new Set(["config", "any"]));
    expect(classifyFile("vercel.json")).toEqual(new Set(["config", "any"]));
    expect(classifyFile("next.config.mjs")).toEqual(new Set(["js-ts", "config", "any"]));
    expect(classifyFile("next.config.ts")).toEqual(new Set(["js-ts", "config", "any"]));
  });

  it("always assigns any to unrecognized extensions and returns fresh sets", () => {
    const first = classifyFile("Dockerfile");
    expect(first).toEqual(new Set(["any"]));
    first.add("js-ts");
    expect(classifyFile("Dockerfile")).toEqual(new Set(["any"]));
  });
});
