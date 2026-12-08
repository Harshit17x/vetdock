import { cac } from "cac";
import { VERSION } from "@vetdock/core";
import { runInitCommand } from "./commands/init.js";
import { runInspectCommand } from "./commands/inspect.js";
import { runRulesCommand, type RulesCommandOptions } from "./commands/rules.js";
import { runScanCommand, type CliIo, type ScanCommandOptions } from "./commands/scan.js";
import { CliUsageError } from "./config.js";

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
export { runScanCommand, runInspectCommand, runRulesCommand, runInitCommand };

const DEFAULT_IO: CliIo = {
  stdout: (text: string) => {
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  },
  stderr: (text: string) => {
    process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
  },
};

function addScanFlags(cmd: ReturnType<ReturnType<typeof cac>["command"]>): void {
  cmd
    .option("--mode <mode>", "Scan mode: all, app, or mcp")
    .option("--fix-prompt", "Output AI-ready Markdown fix checklist")
    .option("--json", "Output JSON ScanResult")
    .option("--sarif <file>", "Write SARIF 2.1.0 report to file")
    .option("--markdown", "Output GitHub PR Markdown report")
    .option("-q, --quiet", "Print only the one-line Ship Gate scorecard in terminal output")
    .option("--staged", "Scan only git-staged files")
    .option("--fail-on <severity>", "Failure threshold: critical, high, medium, or low")
    .option("--rule <id>", "Run only specified rule ID (repeatable or comma-separated)")
    .option("--no-color", "Disable terminal colors");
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
    .command("scan [dir]", "Scan a local app or workspace for pre-ship and MCP security risks")
    .action((dir: string | undefined, options: ScanCommandOptions) =>
      wrapAction(() => runScanCommand(dir, options, io))(),
    );
  addScanFlags(scanCmd);

  const inspectCmd = cli
    .command("inspect <target>", "Inspect an MCP server, skill repo, or GitHub URL in MCP mode")
    .action((target: string | undefined, options: ScanCommandOptions) =>
      wrapAction(() => runInspectCommand(target, options, io))(),
    );
  addScanFlags(inspectCmd);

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

    if (!cli.matchedCommand && argv.length <= 2) {
      cli.outputHelp();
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
