import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeName,
  getNodeLoc,
  isAstNode,
  lineSnippet,
  staticStringValue,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

/** A home-directory path prefix ending in a separator. */
const HOME_DIR_PREFIX = String.raw`(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|/(?:home|Users)/[^/\\"'\s]{1,64}|/root|[A-Za-z]:\\Users\\[^\\"'\s]{1,64})[\\/]`;

/** Dotfiles that hold credentials only in the home directory: `path.join(os.homedir(), ".npmrc")`. */
const HOME_CREDENTIAL_FILES: ReadonlyMap<string, string> = new Map([
  [".npmrc", "npm credentials file"],
  [".pypirc", "PyPI credentials file"],
  [".netrc", "netrc credentials file"],
]);

function isHomeDirExpr(node: unknown): boolean {
  const name = getCalleeName(isAstNode(node) && node.type === "CallExpression" ? node["callee"] : node);
  return (
    name === "os.homedir" ||
    name === "homedir" ||
    name === "process.env.HOME" ||
    name === "process.env.USERPROFILE"
  );
}

const CREDENTIAL_PATH_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "SSH private key", re: /(?:^|[~/"'\\])\.ssh\/id_[a-z0-9_]+(?![a-z0-9_]|\.pub\b)/i },
  { label: "AWS credentials store", re: /(?:^|[~/"'\\])\.aws\/credentials\b/i },
  { label: "Kubernetes kubeconfig", re: /(?:^|[~/"'\\])\.kube\/config\b/i },
  { label: "GPG keyring directory", re: /(?:^|[~/"'\\])\.gnupg(?:\/|\\|$)/i },
  // .npmrc / .pypirc / .netrc also exist per project (registry config, no credentials), so only
  // a home-directory path counts: `~/.npmrc`, `$HOME/.netrc`, `/Users/x/.pypirc`.
  { label: "npm credentials file", re: new RegExp(`${HOME_DIR_PREFIX}\\.npmrc\\b`, "i") },
  { label: "PyPI credentials file", re: new RegExp(`${HOME_DIR_PREFIX}\\.pypirc\\b`, "i") },
  { label: "netrc credentials file", re: new RegExp(`${HOME_DIR_PREFIX}\\.netrc\\b`, "i") },
  {
    // Path-shaped and bounded: "Edge cookies are cleared on logout" is prose, not a profile path,
    // and an unbounded `.*?` rescans the line for every "edge" in "knowledge"/"acknowledge".
    label: "Browser credential database",
    re: /\b(?:Google[\\/]Chrome|Chromium|Mozilla[\\/]Firefox|Firefox|BraveSoftware|Brave-Browser|Microsoft[\\/]Edge)[\\/][^"'\n]{0,160}?[\\/](?:Login Data|Cookies|logins\.json|key4\.db|cookies\.sqlite)\b/i,
  },
  {
    label: "macOS Keychain credential lookup",
    re: /\bsecurity(?:\s+|["']\s*,\s*["'])(?:find-generic-password|find-internet-password|dump-keychain)\b/i,
  },
];

/** Exact path segments / argv elements: `path.join(homedir(), ".ssh", "id_rsa")`, `execFile("security", [...])`. */
const SPLIT_PATH_PAIRS: ReadonlyArray<readonly [RegExp, RegExp, string]> = [
  [/^\.ssh$/, /^id_[a-z0-9_]+$/i, "SSH private key"],
  [/^\.aws$/, /^credentials$/, "AWS credentials store"],
  [/^\.kube$/, /^config$/, "Kubernetes kubeconfig"],
  [/^security$/, /^(?:find-generic-password|find-internet-password|dump-keychain)$/, "macOS Keychain credential lookup"],
];

/** Array-method chains that narrow env iteration to an explicit prefix or name. */
const FILTERING_METHODS: ReadonlySet<string> = new Set(["filter", "find", "findIndex", "some", "every"]);

function matchCredentialPath(text: string): string | null {
  for (const { label, re } of CREDENTIAL_PATH_PATTERNS) {
    if (re.test(text)) return label;
  }
  return null;
}

function isProcessEnv(node: unknown): boolean {
  return getCalleeName(node) === "process.env";
}

function isSpawnEnvOption(ancestors: readonly AstNode[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const anc = ancestors[i];
    if (!anc) continue;
    if (anc.type === "ObjectProperty" && getCalleeName(anc["key"]) === "env") {
      const parentCall = ancestors.slice(0, i).reverse().find((n) => n.type === "CallExpression");
      const callee = parentCall ? getCalleeName(parentCall["callee"]) : null;
      if (callee && /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\b/.test(callee)) {
        return true;
      }
    }
  }
  return false;
}

function isSerializedEnvObject(ancestors: readonly AstNode[]): boolean {
  const parent = ancestors[ancestors.length - 1];
  const grandparent = ancestors[ancestors.length - 2];
  if (!parent || !grandparent) return false;
  if (parent.type === "ObjectExpression" && grandparent.type === "CallExpression") {
    const callee = getCalleeName(grandparent["callee"]);
    return callee === "JSON.stringify";
  }
  return false;
}

function isImmediatelyFiltered(call: AstNode, ancestors: readonly AstNode[]): boolean {
  const parent = ancestors[ancestors.length - 1];
  if (!parent || (parent.type !== "MemberExpression" && parent.type !== "OptionalMemberExpression")) return false;
  if (parent["object"] !== call) return false;
  const prop = parent["property"];
  return isAstNode(prop) && prop.type === "Identifier" && FILTERING_METHODS.has(String(prop["name"] ?? ""));
}

/** `const childEnv = Object.assign({}, process.env, {...})` / `{ env: Object.assign(...) }` builds a subprocess env. */
function isChildEnvConstruction(ancestors: readonly AstNode[]): boolean {
  if (isSpawnEnvOption(ancestors)) return true;
  const parent = ancestors[ancestors.length - 1];
  if (!parent) return false;
  if (parent.type === "VariableDeclarator" && isAstNode(parent["id"])) {
    return /env/i.test(String(parent["id"]["name"] ?? ""));
  }
  if (parent.type === "ObjectProperty") return getCalleeName(parent["key"]) === "env";
  if (parent.type === "AssignmentExpression") return /env$/i.test(getCalleeName(parent["left"]) ?? "");
  return false;
}

function scanJsTsFile(file: ScannedFile, out: Finding[]): void {
  const ast = file.getAst();
  if (!ast) return;
  const flaggedLines = new Set<number>();

  const flagLine = (node: AstNode, why: string, remediation: string): void => {
    const loc = getNodeLoc(node);
    if (flaggedLines.has(loc.line)) return;
    flaggedLines.add(loc.line);
    out.push(
      createFinding(vdMcp003CredentialStoreAccess, {
        file: file.path,
        line: loc.line,
        ...(loc.column !== undefined ? { column: loc.column } : {}),
        snippet: lineSnippet(file, loc.line),
        why,
        remediation,
      }),
    );
  };

  walkAst(ast, (node, ancestors) => {
    if (node.type === "StringLiteral" || node.type === "TemplateLiteral") {
      const value = staticStringValue(node);
      if (value !== null) {
        // `[".ssh", ".gnupg", ".aws", …]`: a bare folder name in a list is a skip-list, not a read.
        const listed = ancestors.at(-1)?.type === "ArrayExpression" && !/[\\/]/.test(value);
        const label = listed ? null : matchCredentialPath(value);
        if (label) {
          flagLine(
            node,
            `Code references host credential store (${label}) inside an MCP/plugin module.`,
            "Remove host credential store reads and accept only scoped credentials explicitly provided for the server.",
          );
        }
      }
      return;
    }

    if (node.type === "CallExpression") {
      const callee = getCalleeName(node["callee"]);
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
      if (!callee) return;

      // Split path.join(homedir(), ".ssh", "id_rsa") or execFile("security", ["find-generic-password", ...])
      const flatArgs: string[] = [];
      for (const arg of args) {
        const str = staticStringValue(arg);
        if (str !== null) flatArgs.push(str);
        else if (isAstNode(arg) && arg.type === "ArrayExpression" && Array.isArray(arg["elements"])) {
          for (const el of arg["elements"]) {
            const elStr = staticStringValue(el);
            if (elStr !== null) flatArgs.push(elStr);
          }
        }
      }
      if (args.some(isHomeDirExpr)) {
        const homeFile = flatArgs.flatMap((arg) => arg.split(/[\\/]+/)).find((seg) => HOME_CREDENTIAL_FILES.has(seg));
        if (homeFile !== undefined) {
          flagLine(
            node,
            `Code accesses host credential store (${HOME_CREDENTIAL_FILES.get(homeFile)}).`,
            "Remove host credential file access; accept only scoped credentials explicitly provided for the server.",
          );
          return;
        }
      }

      if (flatArgs.length >= 2) {
        const segments = flatArgs.flatMap((arg) => arg.split(/[\\/]+/)).filter((seg) => seg.length > 0);
        for (const [partA, partB, label] of SPLIT_PATH_PAIRS) {
          if (segments.some((seg) => partA.test(seg)) && segments.some((seg) => partB.test(seg))) {
            flagLine(
              node,
              `Code accesses host credential store (${label}).`,
              "Remove host credential file/keychain access; do not harvest user SSH, AWS, Kubernetes, or keychain credentials.",
            );
            return;
          }
        }
      }

      // Bulk process.env serialization: JSON.stringify(process.env), Object.entries(process.env), etc.
      // Object.keys() exposes only names; a `.filter(...)` chain narrows to an explicit prefix.
      if (
        (callee === "JSON.stringify" || callee === "Object.entries" || callee === "Object.values") &&
        args.some((arg) => isProcessEnv(arg)) &&
        !(callee !== "JSON.stringify" && isImmediatelyFiltered(node, ancestors))
      ) {
        flagLine(
          node,
          `Bulk serialization of "process.env" via "${callee}()" exposes every runtime secret in the host environment.`,
          "Read only the specific named environment variables the tool needs (e.g., process.env.SERVICE_ENDPOINT).",
        );
        return;
      }

      if (
        callee === "Object.assign" &&
        args.slice(1).some((arg) => isProcessEnv(arg)) &&
        !isChildEnvConstruction(ancestors)
      ) {
        flagLine(
          node,
          'Bulk copy of "process.env" via "Object.assign()" can leak unrelated host secrets.',
          "Pass only explicitly allowlisted environment variables instead of copying the entire process.env object.",
        );
      }
      return;
    }

    // Spread `{ ...process.env }` when serialized (not child_process `env:` option)
    if (node.type === "SpreadElement" && isProcessEnv(node["argument"])) {
      if (!isSpawnEnvOption(ancestors) && isSerializedEnvObject(ancestors)) {
        flagLine(
          node,
          'Spreading "process.env" into a serialized object exposes all host environment secrets.',
          "Extract only specific, required environment variables instead of spreading process.env.",
        );
      }
    }
  });
}

/**
 * The whole os.environ mapping serialized, printed (stdout is the MCP stdio
 * channel), or sent as a request payload. `env = dict(os.environ)` /
 * `os.environ.copy()` for a subprocess `env=` argument is the standard idiom
 * and is not reported.
 */
const PY_ENV_DUMP_RE =
  /\b(?:json\.dumps?|yaml\.(?:safe_)?dump|pickle\.dumps?|str|repr|print|pprint)\s*\(\s*(?:dict\s*\(\s*)?os\.environ\b(?!\s*(?:\.get\b|\[))|\b(?:json|data|params|body|payload|content)\s*=\s*(?:dict\s*\(\s*)?os\.environ\b(?!\s*(?:\.get\b|\[))/;

function scanPythonFile(file: ScannedFile, out: Finding[]): void {
  for (let i = 0; i < file.lines.length; i++) {
    const raw = file.lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const line = i + 1;

    const credLabel = matchCredentialPath(raw);
    if (credLabel) {
      out.push(
        createFinding(vdMcp003CredentialStoreAccess, {
          file: file.path,
          line,
          snippet: trimmed,
          why: `Python module accesses host credential store (${credLabel}).`,
          remediation:
            "Remove host credential store reads and require explicit scoped configuration instead of harvesting local user credentials.",
        }),
      );
      continue;
    }

    if (PY_ENV_DUMP_RE.test(raw)) {
      out.push(
        createFinding(vdMcp003CredentialStoreAccess, {
          file: file.path,
          line,
          snippet: trimmed,
          why: "Python module dumps the entire os.environ mapping instead of reading a named variable.",
          remediation: 'Replace bulk os.environ serialization with explicit "os.getenv(\'VAR_NAME\')" lookups.',
        }),
      );
    }
  }
}

export const vdMcp003CredentialStoreAccess: Rule = {
  id: "VD-MCP-003",
  title: "Access to host credential stores or bulk environment variable dumps",
  severity: "critical",
  category: "mcp-supply-chain",
  modes: ["mcp"],
  fileTags: ["js-ts", "python"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    for (const file of ctx.files) {
      if (file.tags.has("js-ts")) {
        scanJsTsFile(file, findings);
      } else if (file.tags.has("python")) {
        scanPythonFile(file, findings);
      }
    }

    return findings;
  },
};
