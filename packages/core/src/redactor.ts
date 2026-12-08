/**
 * Deterministic secret redaction for finding snippets.
 *
 * Every `Finding.snippet` passes through `redactSnippet()` before it reaches a
 * reporter (terminal, JSON, SARIF, Markdown, PR comment). Redaction fails
 * closed: if anything inside throws, the whole snippet is withheld.
 *
 * Passes run in order, each over the previous pass's output:
 *   1. PEM private-key blocks
 *   2. Known provider token formats, plus webhook URLs whose path is the credential
 *   3. JWTs
 *   4. Credentials embedded in URLs (`scheme://user:password@host`)
 *   5. HTTP auth-scheme credentials (`Bearer …`, `Basic …`)
 *   6. Values assigned to sensitive keys (`KEY=value`, `key: "value"`, `key = "value"`)
 *   7. Values passed to sensitive CLI flags (`--token value`, `"--token", "value"`)
 *   8. Any remaining high-entropy token (length >= 24, Shannon entropy >= 4.2 bits/char)
 *
 * Masked output always contains `****`. Later passes treat that as already
 * redacted, which makes `redactSnippet` idempotent.
 *
 * False-positive guards keep ordinary code readable: code expressions
 * (`process.env.X`, `getToken()`), short values, references (`${VAR}`,
 * `{{ secrets.X }}`), URLs without credentials, file paths, prose, and long
 * human-readable identifiers are left untouched.
 */

export const REDACTION_MASK = "****";
const MASK = REDACTION_MASK;
const WITHHELD = "[snippet withheld: redaction failed]";

const MASK_KEEP_CHARS = 4;
const MASK_FULL_MAX_LENGTH = 10;
const MIN_ASSIGNED_SECRET_LENGTH = 8;
const MIN_ENTROPY_TOKEN_LENGTH = 24;
const MIN_ENTROPY_BITS = 4.2;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Masks a secret value: keeps the first 4 and last 4 characters and replaces
 * the middle with `****`. Values of 10 characters or fewer become `****`.
 */
export function maskSecret(value: string): string {
  const chars = Array.from(String(value));
  if (chars.length <= MASK_FULL_MAX_LENGTH) return MASK;
  return chars.slice(0, MASK_KEEP_CHARS).join("") + MASK + chars.slice(-MASK_KEEP_CHARS).join("");
}

/** Shannon entropy of `value` in bits per character (0 for an empty string). */
export function shannonEntropy(value: string): number {
  const chars = Array.from(value);
  if (chars.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of chars) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / chars.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * Masks every secret found in `snippet`, leaving all other text unchanged.
 * Never throws: on an internal error it returns a placeholder instead of the
 * unredacted input. Non-string input returns `""`.
 */
export function redactSnippet(snippet: string): string {
  if (typeof snippet !== "string") return "";
  if (snippet.length === 0) return snippet;
  try {
    let text = snippet;
    text = redactPemPrivateKeys(text);
    text = redactPatterns(text, PROVIDER_TOKEN_PATTERNS);
    text = redactPatterns(text, JWT_PATTERNS);
    text = redactPatterns(text, URL_CREDENTIAL_PATTERNS);
    text = redactAuthSchemeCredentials(text);
    text = redactSensitiveAssignments(text);
    text = redactSensitiveCliFlags(text);
    text = redactHighEntropyTokens(text);
    return text;
  } catch {
    return WITHHELD;
  }
}

// ---------------------------------------------------------------------------
// Pattern-based passes (1–5)
// ---------------------------------------------------------------------------

type Groups = Partial<Record<string, string>>;

/** The named-groups object that `String.prototype.replace` passes last. */
function groupsOf(args: readonly unknown[]): Groups {
  const last = args[args.length - 1];
  return typeof last === "object" && last !== null ? (last as Groups) : {};
}

/**
 * Applies each pattern in turn. A pattern must capture the secret in a named
 * `secret` group and may capture preserved text before it in `head`. Trailing
 * context must be a lookahead, since consumed text after `secret` is dropped.
 */
function redactPatterns(text: string, patterns: readonly RegExp[]): string {
  let out = text;
  for (const pattern of patterns) {
    out = out.replace(pattern, (match: string, ...args: unknown[]) => {
      const { head = "", secret } = groupsOf(args);
      return secret === undefined ? maskSecret(match) : head + maskSecret(secret);
    });
  }
  return out;
}

const PEM_PRIVATE_KEY_RE =
  /(?<begin>-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----)(?<body>[\s\S]*?)(?<end>-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g;

/**
 * Masks the body of PEM private keys, including keys whose newlines are
 * escaped (`\n` in JSON). Each body line becomes `****`, so the snippet keeps
 * the same number of lines as the source it was cut from.
 */
function redactPemPrivateKeys(text: string): string {
  return text.replace(PEM_PRIVATE_KEY_RE, (match: string, ...args: unknown[]) => {
    const { begin = "", body = "", end = "" } = groupsOf(args);
    return body.trim() === "" ? match : begin + body.replace(/[^\r\n]+/g, MASK) + end;
  });
}

/**
 * Provider formats with distinctive prefixes. Each token must not follow an
 * alphanumeric character, so `task-…` never matches `sk-…`. Body lengths are
 * deliberately permissive so synthetic test fixtures are masked too.
 */
const PROVIDER_TOKEN_PATTERNS: readonly RegExp[] = [
  // Anthropic and OpenAI (project, service-account, admin), then legacy `sk-…`.
  /(?<![A-Za-z0-9])(?<secret>sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{8,})/g,
  /(?<![A-Za-z0-9])(?<secret>sk-[A-Za-z0-9_-]{20,})/g,
  // Stripe secret and restricted keys, webhook signing secrets.
  /(?<![A-Za-z0-9])(?<secret>(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{8,})/g,
  /(?<![A-Za-z0-9])(?<secret>whsec_[A-Za-z0-9_]{16,})/g,
  // GitHub (personal, OAuth, user-to-server, server-to-server, refresh, fine-grained).
  /(?<![A-Za-z0-9])(?<secret>gh[pousr]_[A-Za-z0-9_]{16,})/g,
  /(?<![A-Za-z0-9])(?<secret>github_pat_[A-Za-z0-9_]{16,})/g,
  // GitLab personal access tokens.
  /(?<![A-Za-z0-9])(?<secret>glpat-[A-Za-z0-9_-]{16,})/g,
  // AWS access key IDs (long-lived AKIA, temporary ASIA).
  /(?<![A-Za-z0-9])(?<secret>(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g,
  // Slack bot/user/app/refresh tokens and app-level tokens.
  /(?<![A-Za-z0-9])(?<secret>xox[baprs]-[A-Za-z0-9-]{8,})/g,
  /(?<![A-Za-z0-9])(?<secret>xapp-[A-Za-z0-9-]{8,})/g,
  // Google API keys.
  /(?<![A-Za-z0-9])(?<secret>AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g,
  // npm, Hugging Face, Supabase secret keys, Linear, Notion.
  /(?<![A-Za-z0-9])(?<secret>npm_[A-Za-z0-9]{36})(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])(?<secret>hf_[A-Za-z0-9]{30,})/g,
  /(?<![A-Za-z0-9])(?<secret>sb_secret_[A-Za-z0-9_-]{16,})/g,
  /(?<![A-Za-z0-9])(?<secret>lin_api_[A-Za-z0-9]{32,})/g,
  /(?<![A-Za-z0-9])(?<secret>ntn_[A-Za-z0-9]{32,})/g,
  // SendGrid.
  /(?<![A-Za-z0-9])(?<secret>SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g,
  // Telegram bot tokens.
  /(?<![A-Za-z0-9])(?<secret>[0-9]{8,10}:[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g,
  // Webhook URLs whose path is the credential: keep the host, mask the path.
  /(?<head>https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)(?<secret>[A-Za-z0-9\/_-]{16,})/g,
  /(?<head>https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/)(?<secret>[0-9]+\/[A-Za-z0-9_-]{16,})/g,
];

/** JSON Web Tokens (header.payload.signature); an empty signature covers `alg: none`. */
const JWT_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])(?<secret>eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)/g,
];

/**
 * Schemes are capped at 64 characters: `\b` also fires after every `.` / `-`
 * inside a long `a.b.c…` run, and an unbounded scheme would rescan the rest
 * of the run from each of those positions (quadratic on minified lines).
 */
const URL_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // scheme://user:password@host: mask only the password.
  /(?<head>\b[A-Za-z][A-Za-z0-9+.-]{0,63}:\/\/[^\s:@/?#"'`<>]*:)(?<secret>[^\s@/?#"'`<>]+)(?=@)/g,
  // scheme://<token>@host: a long token used as the username (Git remotes, DSNs).
  /(?<head>\b[A-Za-z][A-Za-z0-9+.-]{0,63}:\/\/)(?<secret>[A-Za-z0-9._~-]{20,})(?=@)/g,
];

const AUTH_SCHEME_RE =
  /(?<head>\b(?:[Bb]earer|[Bb]asic|Token|Bot)[ \t]+)(?<secret>[A-Za-z0-9._~+/-]{8,}=*)/g;

/** `Bearer <credential>` and similar. Requires a digit or 20+ chars so prose like "Bearer authentication" survives. */
function redactAuthSchemeCredentials(text: string): string {
  return text.replace(AUTH_SCHEME_RE, (match: string, ...args: unknown[]) => {
    const { head = "", secret = "" } = groupsOf(args);
    const credentialLike = /\d/.test(secret) || secret.length >= 20;
    return credentialLike ? head + maskSecret(secret) : match;
  });
}

// ---------------------------------------------------------------------------
// Sensitive key vocabulary (passes 6–7)
// ---------------------------------------------------------------------------

/** Substrings of the compacted key (`apiKey` -> `APIKEY`) that mark it as secret-bearing. */
const STRONG_KEY_MARKERS: readonly string[] = [
  "SECRET",
  "TOKEN",
  "PASSWORD",
  "PASSWD",
  "PASSPHRASE",
  "CREDENTIAL",
  "APIKEY",
  "PRIVATEKEY",
  "ACCESSKEY",
  "SIGNINGKEY",
  "ENCRYPTIONKEY",
  "MASTERKEY",
  "AUTHKEY",
  "DATABASEURL",
  "CONNECTIONSTRING",
  "AUTHORIZATION",
];

/** Whole words that mark a key as secret-bearing (`db_pass`, `key`) without matching `passport` or `monkey`. */
const WEAK_KEY_WORDS: ReadonlySet<string> = new Set(["KEY", "KEYS", "PASS", "PWD", "AUTH"]);

/** Words that contain a strong marker but are not secrets. Removed before matching. */
const NON_SECRET_WORDS: ReadonlySet<string> = new Set([
  "TOKENIZER",
  "TOKENIZERS",
  "TOKENIZE",
  "TOKENIZED",
  "TOKENIZATION",
  "SECRETARY",
  "SECRETARIES",
]);

/** A key ending in one of these describes a secret (its length, name, header…) rather than holding it. */
const METADATA_SUFFIXES: ReadonlySet<string> = new Set([
  "LENGTH", "LEN", "MIN", "MAX", "MINIMUM", "MAXIMUM", "COUNT", "SIZE", "LIMIT",
  "TTL", "EXPIRY", "EXPIRES", "EXPIRATION", "AGE", "DURATION", "TIMEOUT", "INTERVAL",
  "AT", "TIMESTAMP", "SECONDS", "MINUTES", "HOURS", "DAYS", "MS", "ROUNDS",
  "PORT", "HOST", "NAME", "NAMES", "TYPE", "HEADER", "FIELD", "PARAM",
  "PATH", "FILE", "FILENAME", "DIR", "ENV", "VAR", "STORAGE", "COOKIE",
  "ENABLED", "DISABLED", "REQUIRED", "PREFIX", "ALGORITHM", "ALG", "FORMAT", "VERSION",
  "LABEL", "PLACEHOLDER", "HINT", "REGEX", "PATTERN", "ENDPOINT", "MODE", "POLICY",
  "STRATEGY", "PROVIDER", "LOCATION",
]);

/** `KEY` preceded by one of these is a data-structure or public key (`primaryKey`, `cacheKey`, `PUBLISHABLE_KEY`). */
const BENIGN_KEY_QUALIFIERS: ReadonlySet<string> = new Set([
  "PRIMARY", "FOREIGN", "COMPOSITE", "SORT", "PARTITION", "RANGE", "HASH", "CACHE",
  "STORAGE", "QUERY", "SEARCH", "I18N", "TRANSLATION", "LOCALE", "HOT", "SHORTCUT",
  "ROW", "LIST", "ITEM", "MAP", "LOOKUP", "INDEX", "UNIQUE", "ROUTE", "REACT",
  "IDEMPOTENCY", "DEDUPE", "DEDUP", "OBJECT", "FIELD", "GROUP", "PUBLIC", "PUBLISHABLE",
]);

/** Enum-like values that sensitive-sounding keys commonly hold (`credentials: "same-origin"`). */
const KNOWN_NON_SECRET_VALUES: ReadonlySet<string> = new Set([
  "same-origin",
  "include",
  "omit",
  "required",
  "optional",
  "enabled",
  "disabled",
  "anonymous",
  "use-credentials",
  "undefined",
  "null",
]);

/** `apiKey` -> [API, KEY]; `OAuth2Token` -> [O, AUTH2, TOKEN]; `x-api-key` -> [X, API, KEY]. */
function splitKeyWords(rawKey: string): string[] {
  return rawKey
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((word) => word.length > 0);
}

/** Keys longer than this are judged by their trailing part (the member name in `a.b.c.apiKey`). */
const MAX_KEY_LENGTH = 200;

function isSensitiveKey(rawKey: string): boolean {
  const key = rawKey.length > MAX_KEY_LENGTH ? rawKey.slice(-MAX_KEY_LENGTH) : rawKey;
  const words = splitKeyWords(key).filter((word) => !NON_SECRET_WORDS.has(word));
  const last = words[words.length - 1];
  if (last === undefined || METADATA_SUFFIXES.has(last)) return false;
  const compact = words.join("");
  if (STRONG_KEY_MARKERS.some((marker) => compact.includes(marker))) return true;
  return words.some((word, i) => {
    if (!WEAK_KEY_WORDS.has(word)) return false;
    const qualifier = i > 0 ? words[i - 1] : undefined;
    return qualifier === undefined || !BENIGN_KEY_QUALIFIERS.has(qualifier);
  });
}

/**
 * A key that is nothing but a weak word (`key`, `auth`) is usually a data
 * structure field: `{ key: "X-Frame-Options", value: "DENY" }`, `{ key: "home.title" }`.
 */
function isLoneWeakKey(rawKey: string): boolean {
  if (rawKey.length > MAX_KEY_LENGTH) return false;
  const words = splitKeyWords(rawKey);
  return words.length === 1 && WEAK_KEY_WORDS.has(words[0] ?? "");
}

/** Two or more plain words joined by `-` `_` `.` `:` `/`: header names, slugs, i18n paths. */
function isDelimitedWordSequence(value: string): boolean {
  const segments = value.split(/[-_.:/]+/);
  return (
    segments.length >= 2 &&
    segments.every((seg) => /^(?:[A-Za-z][a-z]{0,24}|[A-Z]{1,12}|\d{1,4})$/.test(seg))
  );
}

// ---------------------------------------------------------------------------
// Value guards (passes 6–7)
// ---------------------------------------------------------------------------

/** `$VAR`, `${VAR}`, `${{ secrets.X }}`, `{{ vault.x }}`, `%VAR%`, `<your-token>`. */
function isReference(value: string): boolean {
  return (
    /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value) ||
    /^\$\{\{?[^{}]*\}?\}$/.test(value) ||
    /^\{\{[^{}]*\}\}$/.test(value) ||
    /^%[A-Za-z_][A-Za-z0-9_]*%$/.test(value) ||
    /^<[^<>]+>$/.test(value)
  );
}

function hasInterpolation(value: string): boolean {
  return /\$\{|\{\{|#\{/.test(value);
}

function isUrlWithoutCredentials(value: string): boolean {
  return (
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/.test(value) &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]*@/.test(value)
  );
}

/**
 * True for a segment that reads like an identifier, word, or path part:
 * few lower->UPPER flips, at most one embedded number, and no base64-only
 * characters. Random tokens flip case and switch between letters and digits
 * far more often.
 */
function isWordlike(segment: string): boolean {
  if (!/^[A-Za-z0-9_$.@~-]+$/.test(segment)) return false;
  const body = segment.replace(/(?<![0-9])[0-9]+$/, ""); // allow trailing versions: v2, Card2, 2024
  if (body.length === 0) return true;
  let letters = 0;
  let caseFlips = 0;
  let digitEdges = 0;
  let prev = "";
  for (const ch of body) {
    const isLetter = /[A-Za-z]/.test(ch);
    const isDigit = /[0-9]/.test(ch);
    if (isLetter) letters++;
    if (/[a-z]/.test(prev) && /[A-Z]/.test(ch)) caseFlips++;
    if ((/[0-9]/.test(prev) && isLetter) || (/[A-Za-z]/.test(prev) && isDigit)) digitEdges++;
    prev = ch;
  }
  return caseFlips <= letters * 0.2 && digitEdges <= 2 && digitEdges < body.length * 0.15;
}

function looksLikePath(value: string): boolean {
  const path = (value.startsWith("file:") ? value.slice(5) : value).replace(/^[A-Za-z]:(?=[/\\])/, "");
  if (path.length === 0 || /\s/.test(path)) return false;
  const anchored = /^(?:\.{1,2}[/\\]|[/\\~]|@\/)/.test(path);
  const hasExtension = /\.[a-z][a-z0-9]{0,7}$/.test(path);
  if (!anchored && !hasExtension) return false;
  return path
    .split(/[/\\]+/)
    .filter((segment) => segment.length > 0)
    .every(isWordlike);
}

/**
 * One prose word: optional opening bracket/quote, letters with inner
 * apostrophes or hyphens (`don't`, `well-known`, `pre-`), or a short number,
 * then closing punctuation. Inner and closing classes don't overlap, so
 * matching is linear.
 */
const PROSE_WORD_RE = /^[(["'“‘]?(?:[A-Za-z]+(?:['’-]+[A-Za-z]+)*-*|\d{1,3})[)\]"'”’.,!?:;]*$/;

/** Two or more natural-language words, e.g. a validation message or a UI label. */
function isProse(value: string): boolean {
  const words = value.trim().split(/\s+/);
  return (
    words.length >= 2 &&
    words.every((word) => PROSE_WORD_RE.test(word))
  );
}

function stripUnaryPrefix(value: string): string {
  return value.replace(/^(?:!+|\.{3}|[-+~])/, "");
}

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;

/** Unquoted values that are clearly code: calls, index/member access, literals. */
function isCodeExpression(value: string): boolean {
  const v = stripUnaryPrefix(value);
  return (
    /^[A-Za-z_$][\w$-]*(?:\??\.[A-Za-z_$#][\w$]*)*!?[([{<]/.test(v) || // getToken(, env[, Field<, linear-gradient(, $(
    /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$#][\w$]*)+!?$/.test(v) || // process.env.API_KEY
    /^[([{]/.test(v) // object / array / parenthesized literal
  );
}

interface ValueSpan {
  /** Start of the value content (after any opening quote). */
  readonly start: number;
  /** End of the value content (before any closing quote). */
  readonly end: number;
  /** Where scanning resumes after this value. */
  readonly resume: number;
  readonly quoted: boolean;
  /** Unquoted value in a config-file position (`.env`, YAML, CLI flag), not a code reference. */
  readonly configLike: boolean;
}

function shouldMaskValue(value: string, span: ValueSpan): boolean {
  const trimmed = value.trim();
  if (trimmed.length < MIN_ASSIGNED_SECRET_LENGTH) return false;
  if (trimmed.includes(MASK)) return false;
  if (KNOWN_NON_SECRET_VALUES.has(trimmed.toLowerCase())) return false;
  if (isReference(trimmed) || hasInterpolation(trimmed)) return false;
  if (isUrlWithoutCredentials(trimmed) || looksLikePath(trimmed)) return false;
  if (span.quoted) return !isProse(trimmed);
  if (isCodeExpression(trimmed)) return false;
  if (span.configLike) return true;
  // In code, a readable bare identifier (`accessToken`) is a variable reference.
  // A random-looking one (`aB3dE5fG7hJ9`) is a literal secret.
  const bare = stripUnaryPrefix(trimmed);
  return !IDENTIFIER_RE.test(bare) || !isWordlike(bare);
}

// ---------------------------------------------------------------------------
// Value readers
// ---------------------------------------------------------------------------

const QUOTES = new Set(['"', "'", "`"]);

/** Reads a quoted value starting at `at`. Escaped quotes (`\"…\"`) are supported. An unterminated string runs to end of line. */
function readQuotedValue(text: string, at: number): ValueSpan | null {
  const first = text[at];
  let delimiter: string;
  if (first === "\\" && QUOTES.has(text[at + 1] ?? "")) {
    delimiter = text.slice(at, at + 2);
  } else if (first !== undefined && QUOTES.has(first)) {
    delimiter = first;
  } else {
    return null;
  }
  const start = at + delimiter.length;
  let i = start;
  while (i < text.length) {
    if (text.startsWith(delimiter, i)) {
      return { start, end: i, resume: i + delimiter.length, quoted: true, configLike: false };
    }
    const ch = text[i];
    if (ch === "\n" || ch === "\r") break;
    if (ch === "\\" && delimiter.length === 1) {
      const next = text[i + 1];
      if (next === undefined || next === "\n" || next === "\r") break;
      i += 2;
      continue;
    }
    i += 1;
  }
  return { start, end: i, resume: i, quoted: true, configLike: false };
}

/**
 * Where an unquoted value sits:
 * - `code`: may be a variable reference (`token: accessToken`).
 * - `config-line`: key at line start (`.env`, YAML, Dockerfile). Counts as a
 *   literal only if the value ends the line, so `password: hashedPassword,`
 *   in an object literal stays code.
 * - `config`: a position that can't be code: a CLI flag, URL query,
 *   connection string, or kebab-case header key. Always a literal.
 */
type ValueContext = "code" | "config-line" | "config";

/**
 * Reads an unquoted value starting at `at`. A `config-line` value that ends
 * the line is read whole, so `.env` passwords containing `;` or `)` stay
 * intact. Otherwise the value stops at code punctuation or a query-string `&`.
 *
 * Matches with sticky regexes directly on `text`, so the cost is the length of
 * the value, not the rest of the line (long minified lines stay linear).
 */
function readUnquotedValue(text: string, at: number, context: ValueContext): ValueSpan | null {
  if (context === "config-line") {
    const whole = stickyMatch(NON_SPACE_RUN_RE, text, at);
    const endsLine =
      whole.length > 0 &&
      !",;".includes(whole[whole.length - 1] ?? "") &&
      stickyTest(LINE_TAIL_BLANK_OR_COMMENT_RE, text, at + whole.length);
    if (endsLine) {
      return { start: at, end: at + whole.length, resume: at + whole.length, quoted: false, configLike: true };
    }
  }
  const run = stickyMatch(UNQUOTED_VALUE_RUN_RE, text, at);
  if (run.length === 0) return null;
  return { start: at, end: at + run.length, resume: at + run.length, quoted: false, configLike: context === "config" };
}

const NON_SPACE_RUN_RE = /\S+/y;
/** Rest of the line is blank or a `#` / `//` comment. */
const LINE_TAIL_BLANK_OR_COMMENT_RE = /[ \t]*(?:(?:#|\/\/).*)?(?:[\n\r]|$)/y;
const UNQUOTED_VALUE_RUN_RE = /[^\s"'`,;)\]}&]+/y;

function stickyMatch(re: RegExp, text: string, at: number): string {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? "";
}

function stickyTest(re: RegExp, text: string, at: number): boolean {
  re.lastIndex = at;
  return re.test(text);
}

// ---------------------------------------------------------------------------
// Pass 6: sensitive key assignments
// ---------------------------------------------------------------------------

/**
 * `key<sep>` where sep is `=`, `:`, `:=`, `=>`, `==` or `===`. The key may be
 * quoted or escaped-quoted (JSON, Python dicts, `os.environ["KEY"]`) and may
 * carry a TS/Python type annotation before `=` (`apiKey: string = "…"`).
 *
 * Matching is split in two so every character is examined a bounded number of
 * times: KEY_RUN_RE finds each maximal key-like run once, and
 * KEY_SEPARATOR_RE is tried (sticky) only at that run's end. A single
 * `(?<![\w$])…[\w$.-]*…` regex restarts after every `.` / `-` inside a run,
 * which is quadratic on dotted chains or base64url blobs in minified lines.
 * Restarting inside a run can never succeed where the run's own start failed:
 * every suffix of the run ends at the same character, so what follows is
 * identical.
 */
const KEY_RUN_RE = /(?<![\w$])[A-Za-z_$][\w$.-]*/g;
const KEY_SEPARATOR_RE = new RegExp(
  String.raw`\]?(?:[ \t]*:[ \t]*[A-Za-z_$][\w$.]*(?:<[^<>\n]{0,80}>)?(?:\[\])*` +
    String.raw`(?:[ \t]*\|[ \t]*[A-Za-z_$][\w$.]*(?:\[\])*)*(?=[ \t]*=(?![=>])))?` +
    String.raw`[ \t]*(?::=|=>|={1,3}|:)(?![=:])[ \t]*`,
  "y",
);
const WORD_CHAR_RE = /[\w$]/;

/** Text allowed before a key for the line to count as a config line (`.env`, YAML, Dockerfile, shell). */
const CONFIG_LINE_PREFIX_RE = /^[ \t]*(?:(?:export|set|ENV|ARG)[ \t]+|-[ \t]+)?$/;
/** A key indented further than this is not treated as starting a config line. Bounds per-match work. */
const MAX_CONFIG_LINE_PREFIX = 256;

/**
 * Opening quotes a key at `keyAt` may carry, leftmost (preferred) first:
 * `\"key\"`, `"key"`, or bare. A quoted form must start at or after `minStart`
 * and must not follow a word character.
 */
function keyQuoteCandidates(text: string, keyAt: number, minStart: number): string[] {
  const out: string[] = [];
  const followsWord = (start: number): boolean => start > 0 && WORD_CHAR_RE.test(text[start - 1] ?? "");
  const prev = text[keyAt - 1] ?? "";
  if (keyAt - 2 >= minStart && text[keyAt - 2] === "\\" && QUOTES.has(prev) && !followsWord(keyAt - 2)) {
    out.push("\\" + prev);
  }
  if (keyAt - 1 >= minStart && (QUOTES.has(prev) || prev === "\\") && !followsWord(keyAt - 1)) {
    out.push(prev);
  }
  out.push("");
  return out;
}

/** Matches the closing quote and separator after a key run. Returns where the key's text starts and where the value starts. */
function matchKeySeparator(
  text: string,
  keyAt: number,
  keyEnd: number,
  minStart: number,
): { matchStart: number; valueAt: number } | null {
  for (const quote of keyQuoteCandidates(text, keyAt, minStart)) {
    if (!text.startsWith(quote, keyEnd)) continue;
    KEY_SEPARATOR_RE.lastIndex = keyEnd + quote.length;
    if (KEY_SEPARATOR_RE.test(text)) return { matchStart: keyAt - quote.length, valueAt: KEY_SEPARATOR_RE.lastIndex };
  }
  return null;
}

function valueContextFor(key: string, text: string, lineStart: number, matchStart: number): ValueContext {
  if (key.includes(".")) return "code"; // member assignment: self.password = password
  // --flag=…, ?token=…, &key=…, ;Password=…, or a kebab-case key (x-api-key: …)
  const prev = matchStart > lineStart ? (text[matchStart - 1] ?? "") : "";
  if ((prev !== "" && "-?&;".includes(prev)) || key.includes("-")) return "config";
  if (matchStart - lineStart > MAX_CONFIG_LINE_PREFIX) return "code";
  return CONFIG_LINE_PREFIX_RE.test(text.slice(lineStart, matchStart)) ? "config-line" : "code";
}

function redactSensitiveAssignments(text: string): string {
  let out = "";
  let cursor = 0;
  // Match positions only move forward, so the current line start is tracked incrementally.
  let lineStart = 0;
  let scanned = 0;
  let searchFrom = 0;
  for (;;) {
    KEY_RUN_RE.lastIndex = searchFrom;
    const m = KEY_RUN_RE.exec(text);
    if (m === null) break;
    const key = m[0];
    const keyEnd = m.index + key.length;
    const sep = matchKeySeparator(text, m.index, keyEnd, searchFrom);
    searchFrom = keyEnd; // no separator: skip the whole run (see KEY_RUN_RE)
    if (sep === null) continue;
    searchFrom = sep.valueAt; // resume right after the separator to find nested pairs
    if (!isSensitiveKey(key)) continue;
    for (; scanned < sep.matchStart; scanned++) {
      if (text.charCodeAt(scanned) === 10) lineStart = scanned + 1;
    }
    const span =
      readQuotedValue(text, sep.valueAt) ??
      readUnquotedValue(text, sep.valueAt, valueContextFor(key, text, lineStart, sep.matchStart));
    if (span === null) continue;
    const value = text.slice(span.start, span.end);
    if (!shouldMaskValue(value, span)) continue;
    if (isLoneWeakKey(key) && isDelimitedWordSequence(value.trim())) continue;
    out += text.slice(cursor, span.start) + maskSecret(value);
    cursor = span.end;
    searchFrom = span.resume;
  }
  return out + text.slice(cursor);
}

// ---------------------------------------------------------------------------
// Pass 7: sensitive CLI flags
// ---------------------------------------------------------------------------

/** `--token value` (shell) and `"--token", "value"` (JSON `args` arrays in MCP manifests). */
const CLI_FLAG_SOURCE = String.raw`(?<![\w-])(?<flag>--?[A-Za-z][\w-]*)(?:[ \t]+|["'\x60][ \t]*,[ \t]*)(?=\\?["'\x60]|[^\s-])`;

function redactSensitiveCliFlags(text: string): string {
  const re = new RegExp(CLI_FLAG_SOURCE, "g");
  let out = "";
  let cursor = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const flag = (m.groups?.["flag"] ?? "").replace(/^-+/, "");
    if (!isSensitiveKey(flag)) continue;
    const valueAt = re.lastIndex;
    const span = readQuotedValue(text, valueAt) ?? readUnquotedValue(text, valueAt, "config");
    if (span === null) continue;
    const value = text.slice(span.start, span.end);
    if (!shouldMaskValue(value, span)) continue;
    out += text.slice(cursor, span.start) + maskSecret(value);
    cursor = span.end;
    re.lastIndex = span.resume;
  }
  return out + text.slice(cursor);
}

// ---------------------------------------------------------------------------
// Pass 8: high-entropy tokens
// ---------------------------------------------------------------------------

/** Maximal runs of base64/base64url/path characters, plus optional `=` padding. */
const CANDIDATE_TOKEN_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{${MIN_ENTROPY_TOKEN_LENGTH},}={0,2}(?![A-Za-z0-9+/_=-])`,
  "g",
);

/** A long identifier (`useAuthenticatedSupabaseClient`) or path whose every segment reads like a word. */
function isHumanReadableToken(token: string): boolean {
  const segments = token.split(/[/\\]+/).filter((segment) => segment.length > 0);
  return segments.length > 0 && segments.every(isWordlike);
}

function redactHighEntropyTokens(text: string): string {
  return text.replace(CANDIDATE_TOKEN_RE, (token: string) =>
    shannonEntropy(token) >= MIN_ENTROPY_BITS && !isHumanReadableToken(token) ? maskSecret(token) : token,
  );
}
