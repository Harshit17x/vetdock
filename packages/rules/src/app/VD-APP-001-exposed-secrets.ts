import { shannonEntropy, type Finding, type Rule, type ScannedFile } from "@vetdock/core";
import { getNodeLoc, getPropertyKeyName, isAstNode, lineSnippet, staticStringValue, walkAst, type AstNode } from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";

const ENV_TEMPLATE_NAME_RE = /\.(?:example|sample|template|dist)(?:\.|$)/i;

const CLIENT_PUBLIC_PREFIX_RE = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|GATSBY_)/;
const CLIENT_PUBLIC_PREFIXES_LABEL = "NEXT_PUBLIC_/VITE_/PUBLIC_/REACT_APP_/EXPO_PUBLIC_/NUXT_PUBLIC_/GATSBY_";
/**
 * Server-only names that must never carry a client-bundled prefix. Provider API
 * keys (OpenAI, Anthropic, Resend, ...) are billed secrets even though they are
 * "just" API keys; publishable / anon keys are deliberately absent.
 */
const CLIENT_SENSITIVE_PART_RE =
  /(?:SECRET|SERVICE_?ROLE|SERVICE_?KEY|PRIVATE|PASSWORD|ADMIN_?(?:TOKEN|KEY)|MASTER_?KEY|DATABASE_?URL|DB_?URL|(?:OPENAI|ANTHROPIC|CLAUDE|GROQ|MISTRAL|COHERE|REPLICATE|GEMINI|DEEPSEEK|PERPLEXITY|TOGETHER|FIREWORKS|XAI|ELEVENLABS|RESEND|SENDGRID|TWILIO|POSTMARK|MAILGUN)_?(?:API_?)?(?:KEY|TOKEN))/i;

const SENSITIVE_ASSIGN_KEY_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|MASTER_?KEY|AUTH_?KEY|SERVICE_?ROLE|DATABASE_?URL|CONNECTION_?STRING)/i;
const BENIGN_ASSIGN_KEY_RE =
  /(?:ANON_?KEY|PUBLISHABLE_?KEY|PUBLIC_?KEY|PRIMARY_?KEY|FOREIGN_?KEY|CACHE_?KEY|QUERY_?KEY|HASH_?KEY|SORT_?KEY|PARTITION_?KEY|I18N_?KEY|LOCALE_?KEY|TRANSLATION_?KEY|STORAGE_?KEY|LOOKUP_?KEY|ROUTE_?KEY|ROW_?KEY|OBJECT_?KEY|SEARCH_?KEY|IDEMPOTENCY_?KEY|DEDUPE_?KEY|KEY_?PATH|KEY_?FILE|TOKEN_?LENGTH|TOKEN_?EXPIRY|TOKENIZER)/i;

const PLACEHOLDER_VALUE_RE =
  /(?:changeme|change[_-]me|your[_-]|example|placeholder|replace[_-]?(?:me|with)|insert[_-]|[_-]here\b|todo|xxxx+|00000000|synthetic|fixture|dummy|fake|redacted|not[_-]?(?:a[_-]?)?real|do[_-]?not[_-]?use|\.\.\.|<[^<>]*>)/i;
/** Template / CI interpolation anywhere in the value: `${VAR}`, Azure `$(Build.X)`, `{{ secrets.X }}`, Ruby `#{x}`. */
const INTERPOLATION_RE = /\$\{|\$\(|\{\{|#\{/;
/** Publishable client keys: Supabase `sb_publishable_…`, Stripe `pk_live_…` / `pk_test_…`. */
const PUBLISHABLE_KEY_VALUE_RE = /^(?:sb_publishable_|pk_(?:live|test)_|phc_)/;
/** Browser analytics keys are public by design (they ship in every page view). */
const ANALYTICS_KEY_NAME_RE = /(?:^|_)(?:AMPLITUDE|SEGMENT|MIXPANEL|HEAP|LOGROCKET|DATADOG_?RUM|RUDDERSTACK)_?(?:(?:PUBLIC_?)?API_?KEY|WRITE_?KEY|PROJECT_?(?:API_?)?KEY|PROJECT_?TOKEN|CLIENT_?TOKEN|TOKEN)$/i;
/** Secret scanners' own configs (allowlists, baselines) contain key patterns on purpose. */
const SECRET_SCANNER_CONFIG_RE = /(?:^|\/)(?:\.?gitleaks(?:\.toml|rc)?|\.secrets\.baseline|\.trufflehog\.ya?ml|trufflehog\.ya?ml|\.secretlintrc(?:\.json)?|\.talismanrc|detect-secrets\.ya?ml)$/i;
/** Native Firebase config files ship their `AIza…` key inside the app binary by design. */
const FIREBASE_NATIVE_CONFIG_RE = /^(?:google-services\.json|GoogleService-Info\.plist)$/;
/** Object keys that are file paths (`"src/lib/tokenizer.ts": "<sha256>"` in a hash manifest), not credential names. */
const FILE_PATH_KEY_RE = /[\\/]|\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|py|go|rs|sql|css|scss|html|txt|lock|sh)$/i;
/** The same character repeated 10+ times (`aaaaaaaaaa`, `**********`). */
const REPEATED_CHAR_RE = /(.)\1{9,}/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_WITHOUT_CREDS_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/@\s]+(?:\/[^\s]*)?$/;
const FILE_PATH_RE = /^(?:\.{1,2}\/|\/|~\/)[\w./-]+$/;
const ENV_REF_RE = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\}|<[^<>]+>)$/;

const MIN_ENTROPY_LEN = 20;
const MIN_ENTROPY_BITS = 4.2;
/** Hex alphabets top out at 4 bits/char, so `openssl rand -hex 32` secrets need their own floor. */
const HEX_SECRET_RE = /^[0-9a-f]{32,}$/i;
const MIN_HEX_ENTROPY_BITS = 3.0;
/** Local development connection strings (`postgres://postgres:postgres@localhost:5432/db`). */
const LOCAL_DEV_HOST_RE = /@(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?:[:/]|$)/i;

/**
 * Last words of identifiers that describe or label a secret rather than hold it:
 * `tokenClassName`, `apiKeyHeader`, `secretName`, `TOKEN_HASH`, `passwordField`.
 */
const BENIGN_KEY_LAST_WORDS: ReadonlySet<string> = new Set([
  "CLASS", "CLASSNAME", "CLASSES", "STYLE", "STYLES", "LABEL", "TEXT", "TITLE", "PLACEHOLDER", "MESSAGE", "MSG",
  "ICON", "COLOR", "COLOUR", "HEADER", "FIELD", "PARAM", "NAME", "ID", "TYPE", "LENGTH", "COUNT", "EXPIRY",
  "EXPIRES", "TTL", "ENDPOINT", "URI", "URL", "PATH", "FILE", "ENV", "VAR", "PREFIX", "REGEX", "PATTERN",
  "SELECTOR", "HASH", "DIGEST", "CHECKSUM", "SHA", "VERSION", "FORMAT", "MODE", "PROVIDER", "STORAGE", "COOKIE",
  "ROUTE", "EVENT", "STATUS", "ERROR", "HINT", "DESCRIPTION", "LINK", "HREF", "SCHEMA", "INPUT", "BUTTON",
]);

const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const FIREBASE_CONFIG_SIBLING_KEYS: ReadonlySet<string> = new Set([
  "authDomain",
  "projectId",
  "messagingSenderId",
  "appId",
  "storageBucket",
]);
const GOOGLE_API_KEY_LABEL = "Google API key";
const GOOGLE_BROWSER_KEY_RE = /^AIza[0-9A-Za-z_-]{35}$/;

const HIGH_CONFIDENCE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "OpenAI / Anthropic API key", re: /(?<![A-Za-z0-9])sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{8,}/g },
  { label: "Provider secret key", re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g },
  { label: "Stripe live key", re: /(?<![A-Za-z0-9])(?:sk|rk)_live_[A-Za-z0-9_]{8,}/g },
  { label: "Stripe webhook secret", re: /(?<![A-Za-z0-9])whsec_[A-Za-z0-9_]{16,}/g },
  { label: "GitHub token", re: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g },
  { label: "GitLab token", re: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}/g },
  { label: "AWS access key ID", re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g },
  { label: "Slack token", re: /(?<![A-Za-z0-9])(?:xox[baprs]|xapp)-[A-Za-z0-9-]{8,}/g },
  { label: GOOGLE_API_KEY_LABEL, re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g },
  { label: "Package / AI provider token", re: /(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|sb_secret_[A-Za-z0-9_-]{16,})/g },
  { label: "SendGrid API key", re: /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { label: "Private key block", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
];

function basenameOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? path : path.slice(cut + 1);
}

/**
 * Example credentials published in specs and vendor docs. They appear verbatim in
 * countless test suites and grant access to nothing.
 */
const DOCUMENTED_EXAMPLE_SECRETS: ReadonlySet<string> = new Set([
  ["whsec", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join("_"), // Standard Webhooks specification example
  "AKIAIOSFODNN7EXAMPLE", // AWS docs
  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", // AWS docs
  ["sk", "test", "4eC39HqLyjWDarjtT1zdp7dc"].join("_"), // Stripe docs (split so secret scanners skip this file)
  ["pk", "test", "TYooMQauvdEDq54NiTphI7jx"].join("_"), // Stripe docs
]);

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if ([...DOCUMENTED_EXAMPLE_SECRETS].some((example) => trimmed.includes(example))) return true;
  if (ENV_REF_RE.test(trimmed) || INTERPOLATION_RE.test(trimmed)) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (REPEATED_CHAR_RE.test(trimmed)) return true;
  // `sk_live_must_not_leak`: words where a real key has random characters.
  if (/^[a-z]{2}_live_[a-z]+(?:_[a-z]+)+$/.test(trimmed)) return true;
  // `abc123def456ghi789…`: the alphabet typed in chunks.
  return hasSequentialRun(trimmed, 6) || hasSequentialRun(trimmed.replace(/[^A-Za-z]/g, ""), 9);
}

/**
 * Hand-typed fixtures read like `sk_live_ABCDEFGH`, `vbt_1234567890`, or
 * `0123456789abcdef`. A run of 6+ consecutive ascending characters
 * (case-insensitive) almost never occurs in a random credential (~1e-8 per key).
 */
function hasSequentialRun(value: string, minRun: number): boolean {
  const lower = value.toLowerCase();
  let run = 1;
  for (let i = 1; i < lower.length; i++) {
    const prev = lower.charCodeAt(i - 1);
    const cur = lower.charCodeAt(i);
    const alnum = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
    run = alnum(prev) && alnum(cur) && cur === prev + 1 ? run + 1 : 1;
    if (run >= minRun) return true;
  }
  return false;
}

/** Regex source held in a constant: `"(?:token|secret|api[_-]?key)"`. */
function isRegexSource(value: string): boolean {
  if (/\(\?[:=!<]/.test(value)) return true;
  return (value.match(/\\[bdswBDSW]|\[[^\]\s]{1,12}\][?*+]/g) ?? []).length >= 2;
}

/** `eyJ….<payload>.…` whose payload is not base64url JSON (`eyJhbGciOiJIUzI1NiJ9.legacy-anon-key.signature`). */
function isFakeJwtShape(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 3 || !value.startsWith("eyJ")) return false;
  return decodeJwtClaims(value) === null;
}

function splitIdentifierWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => w.length > 0);
}

/** Decodes a JWT payload and returns its `role` / `iss` claims, or null when it is not a JSON JWT. */
function decodeJwtClaims(token: string): { role: string | null; iss: string | null } | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof json !== "object" || json === null) return null;
    const rec = json as Record<string, unknown>;
    return {
      role: typeof rec["role"] === "string" ? rec["role"] : null,
      iss: typeof rec["iss"] === "string" ? rec["iss"] : null,
    };
  } catch {
    return null;
  }
}

/** Supabase anon / authenticated JWTs are designed to ship to browsers. */
function isPublicRoleJwt(value: string): boolean {
  JWT_RE.lastIndex = 0;
  const match = JWT_RE.exec(value.trim());
  if (!match || match[0].length !== value.trim().length) return false;
  const role = decodeJwtClaims(match[0])?.role;
  return role === "anon" || role === "authenticated";
}

/** Kebab / dotted / snake sequences of plain words: `Access-Control-Allow-Origin`, `bg-blue-500`, `home.title`. */
function isDelimitedWordSequence(value: string): boolean {
  const segments = value.split(/[-_.:/[\]()#%!,=@&>]+/).filter((s) => s.length > 0);
  if (segments.length < 3) return false;
  return segments.every((seg) => /^(?:[A-Za-z][a-z]*|[A-Z]+|\d{1,4})$/.test(seg));
}

function isWordlikeIdentifier(value: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)) return false;
  // Two independent linear tests; `/[0-9].*[A-Za-z]|[A-Za-z].*[0-9]/` is quadratic on long digit-free values.
  if (/[0-9]/.test(value) && /[A-Za-z]/.test(value)) {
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
  if (/(?![A-Za-z])\p{L}/u.test(trimmed)) return false; // translated UI text: credentials are ASCII
  if (/^0x[0-9a-f]{40}$/i.test(trimmed)) return false; // public blockchain address (private keys have 64 digits)
  if (/[A-Za-z_]\([^)]*[.,`][^)]*\)/.test(trimmed)) return false; // an expression: `sum(a.b,c)`
  if (isPlaceholder(trimmed)) return false;
  if (UUID_RE.test(trimmed) || URL_WITHOUT_CREDS_RE.test(trimmed) || FILE_PATH_RE.test(trimmed)) return false;
  if (LOCAL_DEV_HOST_RE.test(trimmed)) return false;
  if (isPublicRoleJwt(trimmed) || isFakeJwtShape(trimmed)) return false;
  if (PUBLISHABLE_KEY_VALUE_RE.test(trimmed) || isRegexSource(trimmed)) return false;
  if (isWordlikeIdentifier(trimmed) || isDelimitedWordSequence(trimmed)) return false;
  if (HEX_SECRET_RE.test(trimmed)) return shannonEntropy(trimmed) >= MIN_HEX_ENTROPY_BITS;
  return shannonEntropy(trimmed) >= MIN_ENTROPY_BITS;
}

function isSensitiveAssignKey(key: string): boolean {
  if (!SENSITIVE_ASSIGN_KEY_RE.test(key) || FILE_PATH_KEY_RE.test(key)) return false;
  if (ANALYTICS_KEY_NAME_RE.test(key)) return false;
  if (BENIGN_ASSIGN_KEY_RE.test(key) && !/(?:SECRET|SERVICE_?ROLE|PRIVATE_?KEY)/i.test(key)) {
    return false;
  }
  const last = splitIdentifierWords(key).at(-1);
  const benignLast = last !== undefined && (BENIGN_KEY_LAST_WORDS.has(last) || /^(?:SHA\d*|MD5)$/.test(last));
  if (benignLast && !/(?:DATABASE_?URL|CONNECTION_?STRING)$/i.test(key)) {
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

interface PatternOptions {
  /** Firebase / Google browser keys are public by design (restricted by referrer and security rules). */
  readonly allowPublicGoogleKey?: boolean;
  /**
   * Test / fixture files: the whole literal (not only the matched token) must
   * look real. `"raw failure: api_key=sk_live_ABCDEF…"` and truncated PEM
   * headers are sanitizer fixtures, not leaks.
   */
  readonly fixtureContext?: boolean;
}

/** A PEM block in a fixture counts only with a realistic body (real RSA/EC keys are hundreds of base64 chars). */
const MIN_REAL_PEM_BODY = 200;

/** True when the literal is already covered by the pattern pass (avoids a second, entropy-based finding). */
function matchesHighConfidencePattern(value: string): boolean {
  if (value.includes("eyJ")) {
    JWT_RE.lastIndex = 0;
    for (let m = JWT_RE.exec(value); m !== null; m = JWT_RE.exec(value)) {
      if (decodeJwtClaims(m[0])?.role === "service_role") return true;
    }
  }
  return HIGH_CONFIDENCE_PATTERNS.some(({ re }) => {
    re.lastIndex = 0;
    return re.test(value);
  });
}

function checkServiceRoleJwt(file: ScannedFile, line: number, text: string, out: Finding[]): boolean {
  if (!text.includes("eyJ")) return false;
  JWT_RE.lastIndex = 0;
  for (let m = JWT_RE.exec(text); m !== null; m = JWT_RE.exec(text)) {
    const claims = decodeJwtClaims(m[0]);
    // `supabase-demo` is the CLI's publicly documented local-development key.
    if (claims?.role !== "service_role" || claims.iss === "supabase-demo") continue;
    out.push(
      createFinding(vdApp001ExposedSecrets, {
        file: file.path,
        line,
        snippet: lineSnippet(file, line),
        why: "Detected a hardcoded Supabase service_role JWT, which bypasses every Row Level Security policy.",
        remediation:
          "Rotate the project's JWT secret / service_role key, remove it from source, and read it only from a server-side environment variable.",
      }),
    );
    return true;
  }
  return false;
}

function checkHighConfidencePatterns(
  file: ScannedFile,
  line: number,
  text: string,
  out: Finding[],
  options: PatternOptions = {},
): boolean {
  if (checkServiceRoleJwt(file, line, text, out)) return true;
  for (const { label, re } of HIGH_CONFIDENCE_PATTERNS) {
    if (label === GOOGLE_API_KEY_LABEL && options.allowPublicGoogleKey) continue;
    re.lastIndex = 0;
    const match = re.exec(text);
    if (!match) continue;
    const token = match[0];
    if (isPlaceholder(token)) continue;
    if (options.fixtureContext) {
      if (PLACEHOLDER_VALUE_RE.test(text) || hasSequentialRun(text, 6)) continue;
      if (label === "Private key block" && (text.match(/[A-Za-z0-9+/=]/g) ?? []).length < MIN_REAL_PEM_BODY) continue;
    }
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

/**
 * @param namesOnly - local, git-ignored env files: only client-exposed variable
 *   names are reported (they are inlined into browser bundles at build time);
 *   the secret values themselves never leave the developer's machine.
 */
function scanEnvOrConfigFile(file: ScannedFile, out: Finding[], namesOnly: boolean): void {
  const isEnv = file.tags.has("env");
  const isConfig = file.tags.has("config");
  if (!isEnv && !isConfig) return;
  const nativeFirebaseConfig = FIREBASE_NATIVE_CONFIG_RE.test(basenameOf(file.path));
  const fixtureContext = isTestOrFixturePath(file.path);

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
        // Strip an inline ` # comment` with a fixed-width search (`/\s+#.*$/` backtracks on long whitespace runs).
        const commentAt = rawValue.search(/\s#/);
        const value = stripQuotes(commentAt === -1 ? rawValue : rawValue.slice(0, commentAt));

        if (isClientExposedDangerousVar(key)) {
          out.push(
            createFinding(vdApp001ExposedSecrets, {
              file: file.path,
              line,
              snippet: trimmed,
              why: `Client-exposed environment variable "${key}" carries a sensitive server-only suffix and can be bundled into browser code.`,
              remediation: `Rename "${key}" to remove the client-public prefix (${CLIENT_PUBLIC_PREFIXES_LABEL}) and read it only in server-side code.`,
            }),
          );
          continue;
        }
        if (namesOnly) continue;

        const clientPublic = CLIENT_PUBLIC_PREFIX_RE.test(key);
        if (clientPublic && GOOGLE_BROWSER_KEY_RE.test(value)) continue; // Firebase / Maps browser key
        const matchedPattern = checkHighConfidencePatterns(file, line, value, out, {
          allowPublicGoogleKey: clientPublic,
        });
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

    if (isConfig && !namesOnly) {
      const matchedPattern = checkHighConfidencePatterns(file, line, trimmed, out, {
        allowPublicGoogleKey: nativeFirebaseConfig,
        fixtureContext,
      });
      if (fixtureContext) continue; // only real-looking provider tokens are reported in fixtures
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

/** `{ apiKey: "AIza…", authDomain, projectId, … }` is a Firebase web config, which is public by design. */
function firebaseConfigApiKeyNode(obj: AstNode): AstNode | null {
  const props = Array.isArray(obj["properties"]) ? obj["properties"] : [];
  let apiKeyValue: AstNode | null = null;
  let siblings = 0;
  for (const prop of props) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
    const name = getPropertyKeyName(prop);
    if (name === "apiKey" && isAstNode(prop["value"])) apiKeyValue = prop["value"];
    else if (name && FIREBASE_CONFIG_SIBLING_KEYS.has(name)) siblings += 1;
  }
  return apiKeyValue && siblings >= 1 ? apiKeyValue : null;
}

function scanJsTsFile(file: ScannedFile, out: Finding[]): void {
  const ast = file.getAst();
  if (!ast) return;
  const patternLines = new Set<number>();
  const publicGoogleKeyNodes = new WeakSet<object>();
  // Test files are full of hand-typed credentials for redaction/validation tests:
  // only real-looking provider tokens are reported there, not entropy guesses.
  const fixtureContext = isTestOrFixturePath(file.path);

  walkAst(ast, (node) => {
    if (node.type === "ObjectExpression") {
      const apiKeyNode = firebaseConfigApiKeyNode(node);
      if (apiKeyNode) publicGoogleKeyNodes.add(apiKeyNode);
    }

    if (node.type === "StringLiteral" || node.type === "TemplateLiteral") {
      const value = staticStringValue(node);
      if (value !== null) {
        const loc = getNodeLoc(node);
        const options = { allowPublicGoogleKey: publicGoogleKeyNodes.has(node), fixtureContext };
        if (checkHighConfidencePatterns(file, loc.line, value, out, options)) {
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
            remediation: `Rename "${propName}" without a public client prefix (${CLIENT_PUBLIC_PREFIXES_LABEL}) and keep all privileged tokens inside server-only handlers.`,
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

    if (!fixtureContext && assignKey && rhsNode && isSensitiveAssignKey(assignKey)) {
      for (const lit of extractFallbackStringLiterals(rhsNode)) {
        if (publicGoogleKeyNodes.has(lit.node)) continue;
        const loc = getNodeLoc(lit.node);
        if (patternLines.has(loc.line) || matchesHighConfidencePattern(lit.value)) {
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
      if (SECRET_SCANNER_CONFIG_RE.test(file.path)) continue;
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
        // Inside a git repository, an untracked env file is a local, git-ignored
        // secret store: only its client-exposed names can leak (via the bundle).
        // Outside git (archives, plain folders) every env file is scanned.
        const localOnlyEnv =
          file.tags.has("env") && ctx.gitTrackedFiles.size > 0 && !ctx.gitTrackedFiles.has(file.path);
        scanEnvOrConfigFile(file, findings, localOnlyEnv);
      }
    }

    return findings;
  },
};
