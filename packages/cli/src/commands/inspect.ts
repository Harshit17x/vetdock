import { CliUsageError } from "../config.js";
import { resolveInspectTarget } from "../fetchers/github.js";
import { executeScanCommand, type CliIo, type ScanCommandOptions } from "./scan.js";

export async function runInspectCommand(
  target: string | undefined,
  options: ScanCommandOptions,
  io: CliIo,
): Promise<number> {
  if (!target || target.trim().length === 0) {
    throw new CliUsageError("inspect requires a local directory path or GitHub repository URL.");
  }

  const resolved = await resolveInspectTarget(target);
  try {
    return await executeScanCommand({
      rootDir: resolved.rootDir,
      displayTarget: resolved.displayTarget,
      defaultMode: "mcp",
      options,
      io,
    });
  } finally {
    await resolved.cleanup();
  }
}
