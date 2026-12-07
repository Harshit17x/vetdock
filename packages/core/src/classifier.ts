/**
 * Pure, deterministic path -> FileTag assignment. Looks only at the path,
 * never at file contents, so the same path always gets the same tags.
 */

import { isJsTsPath } from "./parsers/js-ast.js";
import type { FileTag } from "./types.js";

/** Agent instruction / skill files (compared case-insensitively). */
const SKILL_MD_BASENAMES: ReadonlySet<string> = new Set([
  "skill.md",
  "claude.md",
  "agents.md",
  ".cursorrules",
  ".windsurfrules",
  "copilot-instructions.md",
]);

/** MCP server manifests. `.mcp.json` is Claude Code's project-scoped MCP config. */
const MCP_MANIFEST_BASENAMES: ReadonlySet<string> = new Set([
  "mcp.json",
  ".mcp.json",
  "mcp-config.json",
  "tools.json",
  "claude_desktop_config.json",
]);

const CONFIG_EXTENSIONS: ReadonlySet<string> = new Set([".json", ".yaml", ".yml", ".toml"]);

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

function extensionOf(basename: string): string {
  const dot = basename.lastIndexOf(".");
  return dot > 0 ? basename.slice(dot) : "";
}

/** Returns the tags for a path relative to the scan root. Every path gets `"any"`. */
export function classifyFile(relativePath: string): Set<FileTag> {
  const path = toPosix(relativePath);
  const lowerPath = path.toLowerCase();
  const basename = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  const ext = extensionOf(basename);
  const tags = new Set<FileTag>();

  if (basename.startsWith(".env")) tags.add("env");
  if (isJsTsPath(path)) tags.add("js-ts");
  if (ext === ".sql") tags.add("sql");
  if (ext === ".py") tags.add("python");
  if (SKILL_MD_BASENAMES.has(basename)) tags.add("skill-md");
  if (
    MCP_MANIFEST_BASENAMES.has(basename) ||
    lowerPath.includes(".cursor/mcp.json") ||
    lowerPath.includes("claude_desktop_config.json")
  ) {
    tags.add("mcp-manifest");
  }
  if (CONFIG_EXTENSIONS.has(ext) || basename.startsWith("next.config.") || basename === "vercel.json") {
    tags.add("config");
  }
  tags.add("any");
  return tags;
}
