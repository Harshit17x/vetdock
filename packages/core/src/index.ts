export { VERSION } from "./version.js";

export {
  DEFAULT_CONFIG,
  FILE_TAGS,
  RULE_CATEGORIES,
  SCAN_MODES,
  SEVERITIES,
  SEVERITY_RANK,
} from "./types.js";
export type {
  ContextRotReport,
  ContextRotServerEntry,
  ContextRotStatus,
  FileTag,
  Finding,
  FindingMeta,
  Grade,
  JsAst,
  Rule,
  RuleCategory,
  RuleContext,
  RuleError,
  RuleMode,
  ScanMode,
  ScanResult,
  ScannedFile,
  ScannerConfig,
  Severity,
} from "./types.js";

export { createLazyAstGetter, isJsTsPath, JS_TS_EXTENSIONS } from "./parsers/js-ast.js";
export { maskSecret, redactSnippet, REDACTION_MASK, shannonEntropy } from "./redactor.js";
export { ALWAYS_IGNORED, listGitTrackedFiles, MAX_FILE_BYTES, walkWorkspace } from "./walker.js";
export type { WalkOptions, WalkResult } from "./walker.js";
export { classifyFile } from "./classifier.js";
export { calculateScore } from "./scorer.js";
export type { ScoreResult } from "./scorer.js";
export { resolveConfig, runScan } from "./engine.js";
export type { RunScanOptions } from "./engine.js";
