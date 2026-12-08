import {
  classifyFile,
  createLazyAstGetter,
  DEFAULT_CONFIG,
  type RuleContext,
  type ScannedFile,
} from "@vetdock/core";

export function makeFile(path: string, content: string): ScannedFile {
  return {
    path,
    content,
    lines: content.split(/\r?\n/),
    tags: classifyFile(path),
    getAst: createLazyAstGetter(content, path),
  };
}

export function makeCtx(
  files: readonly ScannedFile[],
  gitTrackedFiles: ReadonlySet<string> = new Set(),
): RuleContext {
  return {
    rootDir: "/tmp/vetdock-rules-test",
    files,
    gitTrackedFiles,
    config: DEFAULT_CONFIG,
  };
}
