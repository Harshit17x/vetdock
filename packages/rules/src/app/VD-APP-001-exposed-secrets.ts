import { shannonEntropy, type Finding, type Rule, type ScannedFile } from "@vetdock/core";
import { getNodeLoc, getPropertyKeyName, isAstNode, lineSnippet, staticStringValue, walkAst, type AstNode } from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

const ENV_TEMPLATE_NAME_RE = /\.(?:example|sample|template|dist)(?:\.|$)/i;

const CLIENT_PUBLIC_PREFIX_RE = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_)/;
const CLIENT_SENSITIVE_PART_RE = /(?:SECRET|SERVICE_ROLE|PRIVATE_KEY|ADMIN_TOKEN|DATABASE_URL)/i;

const SENSITIVE_ASSIGN_KEY_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|MASTER_?KEY|AUTH_?KEY|SERVICE_?ROLE|DATABASE_?URL|CONNECTION_?STRING)/i;
const BENIGN_ASSIGN_KEY_RE =
  /(?:ANON_?KEY|PUBLISHABLE_?KEY|PUBLIC_?KEY|PRIMARY_?KEY|FOREIGN_?KEY|CACHE_?KEY|QUERY_?KEY|HASH_?KEY|SORT_?KEY|PARTITION_?KEY|I18N_?KEY|LOCALE_?KEY|TRANSLATION_?KEY|KEY_?PATH|KEY_?FILE|TOKEN_?LENGTH|TOKEN_?EXPIRY|TOKENIZER)/i;

const PLACEHOLDER_VALUE_RE =
  /(?:changeme|your[_-]?api[_-]?key|your[_-]?secret|your[_-]?token|example|placeholder|replace[_-]?me|insert[_-]?here|todo|xxxx+|00000000)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_WITHOUT_CREDS_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/@\s]+(?:\/[^\s]*)?$/;
const FILE_PATH_RE = /^(?:\.{1,2}\/|\/|~\/)[\w./-]+$/;
const ENV_REF_RE = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\}|<[^<>]+>)$/;

const MIN_ENTROPY_LEN = 20;
const MIN_ENTROPY_BITS = 4.2;

const HIGH_CONFIDENCE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "OpenAI / Anthropic API key", re: /(?<![A-Za-z0-9])sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{8,}/g },
  { label: "Provider secret key", re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g },
  { label: "Stripe live key", re: /(?<![A-Za-z0-9])(?:sk|rk)_live_[A-Za-z0-9_]{8,}/g },
  { label: "Stripe webhook secret", re: /(?<![A-Za-z0-9])whsec_[A-Za-z0-9_]{16,}/g },
  { label: "GitHub token", re: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g },
  { label: "GitLab token", re: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}/g },
  { label: "AWS access key ID", re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g },
  { label: "Slack token", re: /(?<![A-Za-z0-9])(?:xox[baprs]|xapp)-[A-Za-z0-9-]{8,}/g },
  { label: "Google API key", re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g },
  { label: "Package / AI provider token", re: /(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|sb_secret_[A-Za-z0-9_-]{16,})/g },
  { label: "SendGrid API key", re: /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { label: "Private key block", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
];

function basenameOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? path : path.slice(cut + 1);
}

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (ENV_REF_RE.test(trimmed)) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  return false;
}

function isWordlikeIdentifier(value: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)) return false;
  if (/[0-9].*[A-Za-z]|[A-Za-z].*[0-9]/.test(value)) {
    const digits = (value.match(/[0-9]/g) ?? []).length;
    if (digits > 2) return false;
  }
  const caseFlips = (value.match(/[a-z][A-Z]/g) ?? []).length;
  return caseFlips <= value.length * 0.18 && !value.includes("_");
}

function isHighEntropySecret(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < MIN_ENTROPY_LEN) return false;
  if (/\s/.test(trimmed)) return false;
  if (isPlaceholder(trimmed)) return false;
  if (UUID_RE.test(trimmed) || URL_WITHOUT_CREDS_RE.test(trimmed) || FILE_PATH_RE.test(trimmed)) return false;
  if (isWordlikeIdentifier(trimmed)) return false;
  return shannonEntropy(trimmed) >= MIN_ENTROPY_BITS;
}

function isSensitiveAssignKey(key: string): boolean {
  if (!SENSITIVE_ASSIGN_KEY_RE.test(key)) return false;
  if (BENIGN_ASSIGN_KEY_RE.test(key) && !/(?:SECRET|SERVICE_?ROLE|PRIVATE_?KEY)/i.test(key)) {
    return false;
  }
  return true;
}

function isClientExposedDangerousVar(name: string): boolean {
  return CLIENT_PUBLIC_PREFIX_RE.test(name) && CLIENT_SENSITIVE_PART_RE.test(name);
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractFallbackStringLiterals(node: unknown): Array<{ value: string; node: AstNode }> {
  const out: Array<{ value: string; node: AstNode }> = [];
  const str = staticStringValue(node);
  if (str !== null && isAstNode(node)) {
    out.push({ value: str, node });
    return out;
  }
  if (isAstNode(node) && node.type === "LogicalExpression" && (node["operator"] === "??" || node["operator"] === "||")) {
    out.push(...extractFallbackStringLiterals(node["left"]));
    out.push(...extractFallbackStringLiterals(node["right"]));
  }
  return out;
}

function checkHighConfidencePatterns(file: ScannedFile, line: number, text: string, out: Finding[]): boolean {
  for (const { label, re } of HIGH_CONFIDENCE_PATTERNS) {
    re.lastIndex = 0;
    const match = re.exec(text);
    if (!match) continue;
    const token = match[0];
    if (isPlaceholder(token)) continue;
    out.push(
      createFinding(vdApp001ExposedSecrets, {
        file: file.path,
        line,
        snippet: lineSnippet(file, line),
        why: `Detected a hardcoded ${label} pattern in source or configuration.`,
        remediation:
          "Revoke and rotate the exposed credential immediately, remove it from source control, and load it from a secure server-side environment variable or secrets manager.",
      }),
    );
    return true;
  }
  return false;
}

function scanEnvOrConfigFile(file: ScannedFile, out: Finding[]): void {
  const isEnv = file.tags.has("env");
  const isConfig = file.tags.has("config");
  if (!isEnv && !isConfig) return;

  for (let i = 0; i < file.lines.length; i++) {
    const rawLine = file.lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const line = i + 1;

    if (isEnv) {
      const envMatch = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
      if (envMatch) {
        const key = envMatch[1] ?? "";
        const rawValue = envMatch[2] ?? "";
        const value = stripQuotes(rawValue.replace(/\s+#.*$/, ""));

        if (isClientExposedDangerousVar(key)) {
          out.push(
            createFinding(vdApp001ExposedSecrets, {
              file: file.path,
              line,
              snippet: trimmed,
              why: `Client-exposed environment variable "${key}" carries a sensitive server-only suffix and can be bundled into browser code.`,
              remediation: `Rename "${key}" to remove the client-public prefix (NEXT_PUBLIC_/VITE_/PUBLIC_/REACT_APP_) and read it only in server-side code.`,
            }),
          );
          continue;
        }

        const matchedPattern = checkHighConfidencePatterns(file, line, value, out);
        if (!matchedPattern && isSensitiveAssignKey(key) && isHighEntropySecret(value)) {
          out.push(
            createFinding(vdApp001ExposedSecrets, {
              file: file.path,
              line,
              snippet: trimmed,
              why: `Sensitive environment key "${key}" contains a high-entropy secret literal.`,
              remediation:
                "Replace committed credentials with empty placeholders in sample/template files and inject real secrets at runtime via your deployment platform.",
            }),
          );
        }
        continue;
      }
    }

    if (isConfig) {
      const matchedPattern = checkHighConfidencePatterns(file, line, trimmed, out);
      const kvMatch = /["']?([A-Za-z_$][\w.-]*)["']?\s*[:=]\s*["']([^"'\n]+)["']/.exec(trimmed);
      if (kvMatch) {
        const key = kvMatch[1] ?? "";
        const value = kvMatch[2] ?? "";
        if (isClientExposedDangerousVar(key)) {
          out.push(
            createFinding(vdApp001ExposedSecrets, {
              file: file.path,
              line,
              snippet: trimmed,
              why: `Client-exposed environment key "${key}" is configured with a sensitive server-only name.`,
              remediation: `Remove "${key}" from client-exposed configuration and keep sensitive credentials server-side only.`,
            }),
          );
        } else if (!matchedPattern && isSensitiveAssignKey(key) && isHighEntropySecret(value)) {
          out.push(
            createFinding(vdApp001ExposedSecrets, {
              file: file.path,
              line,
              snippet: trimmed,
              why: `Configuration key "${key}" holds a high-entropy secret literal.`,
              remediation: "Move hardcoded configuration secrets into runtime environment variables or a secrets manager.",
            }),
          );
        }
      }
    }
  }
}

function scanJsTsFile(file: ScannedFile, out: Finding[]): void {
  const ast = file.getAst();
  if (!ast) return;
  const patternLines = new Set<number>();

  walkAst(ast, (node) => {
    if (node.type === "StringLiteral" || node.type === "TemplateLiteral") {
      const value = staticStringValue(node);
      if (value !== null) {
        const loc = getNodeLoc(node);
        if (checkHighConfidencePatterns(file, loc.line, value, out)) {
          patternLines.add(loc.line);
        }
      }
      return;
    }

    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      const prop = node["property"];
      let propName: string | null = null;
      if (node["computed"] === true) {
        propName = staticStringValue(prop);
      } else if (isAstNode(prop) && prop.type === "Identifier" && typeof prop["name"] === "string") {
        propName = prop["name"];
      }
      if (propName && isClientExposedDangerousVar(propName)) {
        const loc = getNodeLoc(node);
        out.push(
          createFinding(vdApp001ExposedSecrets, {
            file: file.path,
            line: loc.line,
            ...(loc.column !== undefined ? { column: loc.column } : {}),
            snippet: lineSnippet(file, loc.line),
            why: `Client-exposed environment variable "${propName}" exposes a sensitive server credential to client bundles.`,
            remediation: `Rename "${propName}" without a public client prefix and keep all privileged tokens inside server-only handlers.`,
          }),
        );
      }
      return;
    }

    let assignKey: string | null = null;
    let rhsNode: unknown = null;

    if (node.type === "VariableDeclarator") {
      const id = node["id"];
      if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
        assignKey = id["name"];
        rhsNode = node["init"];
      }
    } else if (node.type === "AssignmentExpression") {
      const left = node["left"];
      if (isAstNode(left) && left.type === "Identifier" && typeof left["name"] === "string") {
        assignKey = left["name"];
      } else if (
        isAstNode(left) &&
        left.type === "MemberExpression" &&
        isAstNode(left["property"]) &&
        left["property"].type === "Identifier" &&
        typeof left["property"]["name"] === "string"
      ) {
        assignKey = left["property"]["name"];
      }
      rhsNode = node["right"];
    } else if (node.type === "ObjectProperty" || node.type === "PropertyDefinition" || node.type === "ClassProperty") {
      assignKey = getPropertyKeyName(node);
      rhsNode = node["value"];
    }

    if (assignKey && rhsNode && isSensitiveAssignKey(assignKey)) {
      for (const lit of extractFallbackStringLiterals(rhsNode)) {
        const loc = getNodeLoc(lit.node);
        if (patternLines.has(loc.line) || HIGH_CONFIDENCE_PATTERNS.some(({ re }) => {
          re.lastIndex = 0;
          return re.test(lit.value);
        })) {
          continue;
        }
        if (isHighEntropySecret(lit.value)) {
          out.push(
            createFinding(vdApp001ExposedSecrets, {
              file: file.path,
              line: loc.line,
              ...(loc.column !== undefined ? { column: loc.column } : {}),
              snippet: lineSnippet(file, loc.line),
              why: `Sensitive identifier "${assignKey}" is assigned a hardcoded high-entropy string literal.`,
              remediation:
                "Remove hardcoded secrets from source code, rotate the exposed value, and read credentials from server-only environment variables.",
            }),
          );
        }
      }
    }
  });
}

export const vdApp001ExposedSecrets: Rule = {
  id: "VD-APP-001",
  title: "Exposed secrets, tracked .env files, or client-exposed sensitive env vars",
  severity: "critical",
  category: "secrets",
  modes: ["app"],
  fileTags: ["env", "js-ts", "config"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    for (const file of ctx.files) {
      const base = basenameOf(file.path);
      if (file.tags.has("env") && ctx.gitTrackedFiles.has(file.path) && !ENV_TEMPLATE_NAME_RE.test(base)) {
        findings.push(
          createFinding(vdApp001ExposedSecrets, {
            file: file.path,
            line: 1,
            snippet: lineSnippet(file, 1) || file.path,
            why: `Environment file "${file.path}" is tracked in Git and can leak runtime secrets into repository history.`,
            remediation: `Run "git rm --cached ${file.path}", add it to .gitignore, and rotate any secrets that were committed.`,
          }),
        );
      }

      if (file.tags.has("js-ts")) {
        scanJsTsFile(file, findings);
      } else {
        scanEnvOrConfigFile(file, findings);
      }
    }

    return findings;
  },
};
