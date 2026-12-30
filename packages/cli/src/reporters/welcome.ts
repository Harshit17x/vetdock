import { VERSION } from "@vetdock/core";
import { colors } from "./ui.js";

/** Shown when `vetdock` runs with no command: what it does and the four commands people need. */
export function formatWelcome(useColor?: boolean): string {
  const c = colors(useColor);
  const cmd = (text: string) => c.bold(c.green(text));
  const lines = [
    "",
    `  ${c.bold(c.green("▌"))} ${c.bold("VetDock")} ${c.dim(`v${VERSION}`)}  ${c.dim("·")}  security checks for AI-built apps and MCP servers`,
    `  ${c.dim("100% local · no login · no telemetry · never runs the code it checks")}`,
    "",
    `  ${c.bold("Before you ship")}`,
    `    ${cmd("npx vetdock scan .")}                 find leaked keys, open databases, unprotected routes`,
    `    ${cmd("npx vetdock scan . --fix-prompt")}    turn the findings into a checklist for your AI agent`,
    "",
    `  ${c.bold("Before you trust an MCP server or package")}`,
    `    ${cmd("npx vetdock inspect <github-url>")}   vet a server or skill without installing it`,
    `    ${cmd("npx vetdock inspect npm:<package>")}  same, straight from npm (or pypi:<package>)`,
    `    ${cmd("npx vetdock check <package>")}        does it exist? is it brand new? is it a typo?`,
    "",
    `  ${c.bold("The MCP servers you already use")}`,
    `    ${cmd("npx vetdock audit")}                  check Claude, Cursor, VS Code, Windsurf, Gemini, Codex configs`,
    `    ${cmd("npx vetdock audit --deep --pin")}     scan their source and get warned when they change`,
    "",
    `  ${c.bold("Let your AI agent use VetDock")}`,
    `    ${cmd("claude mcp add vetdock -- npx -y vetdock mcp")}`,
    "",
    `  ${c.dim("All commands and flags: npx vetdock --help · docs: https://github.com/Harshit17x/vetdock")}`,
    "",
  ];
  return lines.join("\n");
}
