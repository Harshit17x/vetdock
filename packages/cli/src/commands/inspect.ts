import { CliUsageError } from "../config.js";
import { resolveInspectTarget } from "../fetchers/github.js";
import { motionFor } from "../reporters/motion.js";
import { executeScanCommand, type CliIo, type ScanCommandOptions } from "./scan.js";

export async function runInspectCommand(
  target: string | undefined,
  options: ScanCommandOptions,
  io: CliIo,
): Promise<number> {
  if (!target || target.trim().length === 0) {
    throw new CliUsageError("inspect requires a local directory path, a GitHub repository URL, npm:<package> or pypi:<package>.");
  }

  const motion = motionFor(io.motion, options);
  const resolved = await (motion
    ? motion.during(`Fetching ${target} (nothing is installed or run)`, () => resolveInspectTarget(target))
    : resolveInspectTarget(target));
  try {
    return await executeScanCommand({
      rootDir: resolved.rootDir,
      displayTarget: resolved.displayTarget,
      defaultMode: "mcp",
      options,
      io,
      untrusted: true,
    });
  } finally {
    await resolved.cleanup();
  }
}
