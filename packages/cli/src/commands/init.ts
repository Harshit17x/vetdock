import { access, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DEFAULT_CONFIG } from "@vetdock/core";
import type { CliIo } from "./scan.js";

const STARTER_IGNORE = `# VetDock ignore patterns (uses .gitignore syntax)
examples/
`;

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function runInitCommand(dir: string | undefined, io: CliIo): Promise<number> {
  const rootDir = resolve(dir ?? ".");
  const rcPath = resolve(rootDir, ".vetdockrc.json");
  const ignorePath = resolve(rootDir, ".vetdockignore");

  if (await fileExists(rcPath)) {
    io.stdout("Skipped .vetdockrc.json (already exists)");
  } else {
    const rcContent = `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`;
    await writeFile(rcPath, rcContent, "utf8");
    io.stdout("Created .vetdockrc.json");
  }

  if (await fileExists(ignorePath)) {
    io.stdout("Skipped .vetdockignore (already exists)");
  } else {
    await writeFile(ignorePath, STARTER_IGNORE, "utf8");
    io.stdout("Created .vetdockignore");
  }

  return 0;
}
