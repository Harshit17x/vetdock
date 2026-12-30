import { cac } from "cac";
import { VERSION } from "@vetdock/core";
import { runAuditCommand, type AuditCommandOptions } from "./commands/audit.js";
import { runCheckCommand } from "./commands/check.js";
import { runInitCommand } from "./commands/init.js";
import { runInspectCommand } from "./commands/inspect.js";
import { runRulesCommand, type RulesCommandOptions } from "./commands/rules.js";
import { runScanCommand, type CliIo, type ScanCommandOptions } from "./commands/scan.js";
import { CliUsageError } from "./config.js";
import { canAnimate, createMotion, motionFor } from "./reporters/motion.js";
import { formatWelcome } from "./reporters/welcome.js";

export const CLI_VERSION = VERSION;

export { CliUsageError, loadRcConfig, listGitStagedFiles } from "./config.js";
export {
  extractTarGzSafely,
  fetchGitHubArchive,
  parseGitHubUrl,
  resolveInspectTarget,
} from "./fetchers/github.js";
export { formatFixPrompt } from "./reporters/fix-prompt.js";
export { formatJsonReport } from "./reporters/json.js";
export { formatMarkdownReport } from "./reporters/markdown.js";
export { formatSarifReport } from "./reporters/sarif.js";
export { formatTerminalReport } from "./reporters/terminal.js";
export { runScanCommand, runInspectCommand, runRulesCommand, runInitCommand, runAuditCommand, runCheckCommand };
export { runAudit } from "./commands/audit.js";
export { checkServer, packageOf } from "./audit/checks.js";
export { parseConfigText, parseCodexToml, stripJsonc, knownConfigLocations } from "./audit/configs.js";
export { comparePins, configHash } from "./audit/pins.js";
export { checkPackage, verifyDependencies } from "./deps/verify.js";
export { parsePackageTarget } from "./fetchers/registry.js";
export { callTool, handleMessage, TOOLS as MCP_TOOLS } from "./mcp/server.js";
export { formatWelcome } from "./reporters/welcome.js";

const DEFAULT_IO: CliIo = {
  stdout: (text: string) => {
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  },
  stderr: (text: string) => {
    process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
  },
  ...(canAnimate()
    ? {
        motion: createMotion({
          write: (text) => void process.stdout.write(text),
          columns: () => process.stdout.columns || 80,
        }),
      }
    : {}),
};

function addScanFlags(cmd: ReturnType<ReturnType<typeof cac>["command"]>): void {
  cmd
    .option("--mode <mode>", "Scan mode: all, app, or mcp")
    .option("--fix-prompt", "Output AI-ready Markdown fix checklist")
    .option("--json", "Output JSON ScanResult")
    .option("--sarif <file>", "Write SARIF 2.1.0 report to file")
    .option("--markdown", "Output GitHub PR Markdown report")
    .option("-q, --quiet", "Print only the one-line Ship Gate scorecard in terminal output")
    .option("-v, --verbose", "Show every location with its own explanation and fix")
    .option("--staged", "Scan only git-staged files")
    .option("--fail-on <severity>", "Failure threshold: critical, high, medium, or low")
    .option("--rule <id>", "Run only specified rule ID (repeatable or comma-separated)")
    .option("--verify-deps", "Check every dependency against npm/PyPI (catches hallucinated and brand-new packages; needs network)")
    .option("--no-color", "Disable terminal colors")
    .option("--no-animation", "Print the report at once, without animation");
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const cli = cac("vetdock");
  let exitCode = 0;
  let handledAction = false;
  let actionPromise: Promise<void> | null = null;

  const wrapAction = (fn: () => Promise<number> | number) => {
    return () => {
      handledAction = true;
      actionPromise = (async () => {
        exitCode = await fn();
      })();
    };
  };

  const scanCmd = cli
    .command("scan [dir]", "Scan your project before you ship (secrets, auth, database rules, injection, MCP files)")
    .action((dir: string | undefined, options: ScanCommandOptions) =>
      wrapAction(() => runScanCommand(dir, options, io))(),
    );
  addScanFlags(scanCmd);

  const inspectCmd = cli
    .command("inspect <target>", "Vet an MCP server or skill before installing it (GitHub URL, npm:<pkg>, pypi:<pkg>, or folder)")
    .action((target: string | undefined, options: ScanCommandOptions) =>
      wrapAction(() => runInspectCommand(target, options, io))(),
    );
  addScanFlags(inspectCmd);

  cli
    .command("audit", "Check the MCP servers already set up in Claude, Cursor, VS Code, Windsurf, Gemini, Codex")
    .option("--deep", "Also download each server's package and scan its source (read only; needs network)")
    .option("--pin", "Approve the current servers; later audits flag any change (rug pulls, edited configs)")
    .option("--pins <file>", "Pin file to use (default ~/.vetdock/mcp-pins.json)")
    .option("--config <file>", "Audit a specific MCP config file (repeatable)")
    .option("--json", "Output JSON")
    .option("--sarif <file>", "Write SARIF 2.1.0 report to file")
    .option("-q, --quiet", "Print only the one-line scorecard")
    .option("-v, --verbose", "Show every location with its own explanation and fix")
    .option("--fail-on <severity>", "Failure threshold: critical, high, medium, or low")
    .option("--no-color", "Disable terminal colors")
    .option("--no-animation", "Print the report at once, without animation")
    .action((options: AuditCommandOptions) => wrapAction(() => runAuditCommand(options, io))());

  cli
    .command("check <package>", "Check a package before installing it: exists? brand new? typo of a popular one?")
    .option("--json", "Output JSON")
    .option("--no-color", "Disable terminal colors")
    .option("--no-animation", "Print the report at once, without animation")
    .action((pkg: string, options: { json?: boolean; color?: boolean; animation?: boolean }) =>
      wrapAction(() => runCheckCommand(pkg, options, io))(),
    );

  cli
    .command("mcp", "Run VetDock as an MCP server (stdio) so Claude Code, Cursor and others can call it")
    .action(() =>
      wrapAction(async () => {
        const { startMcpServer } = await import("./mcp/server.js");
        return startMcpServer();
      })(),
    );

  cli
    .command("rules", "List all built-in VetDock rules")
    .option("--json", "Output rules as JSON")
    .option("--no-color", "Disable terminal colors")
    .action((options: RulesCommandOptions) => wrapAction(() => runRulesCommand(options, io))());

  cli
    .command("init [dir]", "Create starter .vetdockrc.json and .vetdockignore")
    .action((dir: string | undefined) => wrapAction(() => runInitCommand(dir, io))());

  cli.on("command:*", () => {
    handledAction = true;
    io.stderr(`Unknown command: ${cli.args.join(" ")}. Run "vetdock --help" for usage.`);
    exitCode = 2;
  });

  cli.help();
  cli.version(CLI_VERSION);

  try {
    const parsed = cli.parse([...argv], { run: false });
    if (parsed.options["help"] || parsed.options["version"]) {
      return 0;
    }

    // `--no-color` makes the parser default color to true. Only an explicit --color may force it into a pipe.
    if (cli.options["color"] === true && !argv.includes("--color")) delete cli.options["color"];

    if (!cli.matchedCommand && argv.length <= 2) {
      const motion = motionFor(io.motion);
      if (motion) await motion.reveal(formatWelcome());
      else io.stdout(formatWelcome());
      return 0;
    }

    cli.runMatchedCommand();
    if (actionPromise) {
      await actionPromise;
    } else if (!handledAction) {
      cli.outputHelp();
      return 0;
    }
    return exitCode;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`Error: ${error.message}`);
      return 2;
    }
    const msg = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${msg}`);
    return 2;
  }
}
