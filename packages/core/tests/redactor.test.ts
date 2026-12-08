import { describe, expect, it } from "vitest";
import { maskSecret, redactSnippet, REDACTION_MASK, shannonEntropy } from "../src/index.js";

describe("maskSecret", () => {
  it("masks short values completely and keeps 4+4 chars for longer values", () => {
    expect(REDACTION_MASK).toBe("****");
    expect(maskSecret("")).toBe("****");
    expect(maskSecret("short")).toBe("****");
    expect(maskSecret("1234567890")).toBe("****");
    expect(maskSecret("12345678901")).toBe("1234****8901");
    expect(maskSecret("syntheticSecretValue99")).toBe("synt****ue99");
  });

  it("handles multi-byte Unicode codepoints without splitting surrogate pairs", () => {
    const value = "😀😁😂😃😄😅😆😉😊😋😎"; // 11 codepoints
    expect(maskSecret(value)).toBe("😀😁😂😃****😉😊😋😎");
  });
});

describe("shannonEntropy", () => {
  it("returns 0 for empty or single-character strings and >= 4.2 for random-like strings", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaaaaaaaaaa")).toBe(0);
    expect(shannonEntropy("abababab")).toBeCloseTo(1, 5);
    expect(shannonEntropy("k9XmP2qR7vT4wZ8nL3cB6jF5yH1dS0aG")).toBeGreaterThanOrEqual(4.2);
  });
});

describe("redactSnippet", () => {
  it("masks synthetic provider token formats while preserving surrounding context", () => {
    const cases: Array<[string, string]> = [
      ["const k = 'sk-proj-SYNTHETIC0000111122223333';", "const k = 'sk-p****3333';"],
      ["const a = 'sk-ant-SYNTHETIC0000111122223333';", "const a = 'sk-a****3333';"],
      ["const s = 'sk_test_SYNTHETIC000011112222';", "const s = 'sk_t****2222';"],
      ["const l = 'sk_live_SYNTHETIC000011112222';", "const l = 'sk_l****2222';"],
      ["const g = 'ghp_SYNTHETIC00001111222233334444';", "const g = 'ghp_****4444';"],
      ["const p = 'github_pat_SYNTHETIC0000111122223333';", "const p = 'gith****3333';"],
      ["const aws = 'AKIA0000SYNTHETIC123';", "const aws = 'AKIA****C123';"],
      ["const slack = 'xoxb-00000000-00000000-SYNTHETIC0';", "const slack = 'xoxb****TIC0';"],
    ];

    for (const [input, expected] of cases) {
      expect(redactSnippet(input)).toBe(expected);
    }
  });

  it("masks Slack and Discord webhook credential paths while keeping the origin", () => {
    const slack = "https://hooks.slack.com/services/T00000000/B00000000/SYNTHETICWEBHOOK000";
    expect(redactSnippet(slack)).toBe("https://hooks.slack.com/services/T000****K000");

    const discord = "https://discord.com/api/webhooks/123456789012345678/SYNTHETIC_DISCORD_TOKEN_0000";
    expect(redactSnippet(discord)).toBe("https://discord.com/api/webhooks/1234****0000");
  });

  it("masks signed and unsigned JWTs", () => {
    const signedJwt = "Authorization: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.SYNTHETIC_SIG_000000";
    expect(redactSnippet(signedJwt)).toBe("Authorization: eyJh****0000");

    const unsignedJwt = "token=eyJhbGciOiJub25lIn0.eyJzdWIiOiJzeW50aGV0aWMifQ.";
    expect(redactSnippet(unsignedJwt)).toBe("token=eyJh****ifQ.");
  });

  it("masks URL credentials and auth headers while sparing ordinary URLs and prose", () => {
    expect(redactSnippet("postgres://dbuser:syntheticPass12345@db.example.com:5432/app")).toBe(
      "postgres://dbuser:synt****2345@db.example.com:5432/app",
    );
    expect(redactSnippet("https://syntheticlongtoken12345678@github.com/org/repo.git")).toBe(
      "https://synt****5678@github.com/org/repo.git",
    );
    expect(redactSnippet("Authorization: Bearer syntheticTokenValue12345")).toBe(
      "Authorization: Bearer synt****2345",
    );

    expect(redactSnippet("https://api.example.com/v1/users/profile")).toBe(
      "https://api.example.com/v1/users/profile",
    );
    expect(redactSnippet("Use Bearer authentication for API calls.")).toBe(
      "Use Bearer authentication for API calls.",
    );
  });

  it("masks PEM private key bodies line-by-line while preserving delimiters and line count", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "SYNTHETICKEYBODYLINEONE0000000000000",
      "SYNTHETICKEYBODYLINETWO0000000000000",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const redacted = redactSnippet(pem);
    expect(redacted.split("\n")).toEqual([
      "-----BEGIN RSA PRIVATE KEY-----",
      "****",
      "****",
      "-----END RSA PRIVATE KEY-----",
    ]);
  });

  it("masks sensitive env, code, JSON, and CLI flag assignments", () => {
    expect(redactSnippet("API_SECRET=synthetic_secret_value_99")).toBe("API_SECRET=synt****e_99");
    expect(redactSnippet("DB_PASSWORD=synthetic;pass)word99")).toBe("DB_PASSWORD=synt****rd99");
    expect(redactSnippet('{"apiKey": "syntheticApiKeyValue123"}')).toBe('{"apiKey": "synt****e123"}');
    expect(redactSnippet('const clientSecret: string = "syntheticClientSecret99";')).toBe(
      'const clientSecret: string = "synt****et99";',
    );
    expect(redactSnippet('os.environ["OPENAI_API_KEY"] = "syntheticEnvKey12345"')).toBe(
      'os.environ["OPENAI_API_KEY"] = "synt****2345"',
    );
    expect(redactSnippet("--token syntheticCliToken12345")).toBe("--token synt****2345");
    expect(redactSnippet('["--api-key", "syntheticMcpArgKey123"]')).toBe('["--api-key", "synt****y123"]');
  });

  it("masks standalone high-entropy tokens while preserving readable identifiers and paths", () => {
    const snippet = 'const raw = "k9XmP2qR7vT4wZ8nL3cB6jF5yH1dS0aG";';
    expect(redactSnippet(snippet)).toBe('const raw = "k9Xm****S0aG";');

    const longIdentifier = "export function useAuthenticatedSupabaseClientSession() { return null; }";
    expect(redactSnippet(longIdentifier)).toBe(longIdentifier);

    const longPath = 'import { helper } from "packages/core/src/parsers/typescript-ast-walker.ts";';
    expect(redactSnippet(longPath)).toBe(longPath);

    const taskName = 'const label = "task-project-helper-function";';
    expect(redactSnippet(taskName)).toBe(taskName);
  });

  it("preserves code expressions, placeholders, metadata keys, benign qualifiers, and prose", () => {
    const untouchedCases = [
      "const apiKey = process.env.API_KEY;",
      "const token = getToken();",
      "const cfg = { password: hashedPassword, credentials: 'same-origin' };",
      "API_KEY=${API_KEY}",
      "TOKEN={{ secrets.TOKEN }}",
      "PASSWORD=<your-password>",
      "const tokenLength = 32;",
      'const apiKeyHeader = "x-custom-auth-header";',
      'const primaryKey = "user_account_identifier";',
      'const NEXT_PUBLIC_PUBLISHABLE_KEY = "pk_test_synthetic_public_value";',
      'const tokenizer = "cl100k_base_encoding";',
      'const passwordError = "Password must contain at least one number";',
      'const privateKeyPath = "/etc/ssl/private/server.pem";',
    ];

    for (const line of untouchedCases) {
      expect(redactSnippet(line)).toBe(line);
    }
  });

  it("keeps header names and dotted/kebab identifiers under a bare `key` field readable (Phase 4)", () => {
    // Regression: VD-APP-004 CORS snippets rendered as `{ key: "Acce****igin", value: "*" }`.
    const untouchedCases = [
      '{ key: "Access-Control-Allow-Origin", value: "*" },',
      '{ key: "X-Frame-Options", value: "DENY" },',
      '{ key: "Content-Security-Policy", value: "default-src \'self\'" },',
      "const item = { key: 'home.hero.title', label: 'Welcome' };",
    ];
    for (const line of untouchedCases) {
      expect(redactSnippet(line)).toBe(line);
    }

    // A bare `key` holding a random-looking value is still masked.
    const masked = redactSnippet('const cfg = { key: "q8W3eR7tY2uI9oP4aS6dF1gH5jK0lZ" };');
    expect(masked).not.toContain("q8W3eR7tY2uI9oP4aS6dF1gH5jK0lZ");
    // Compound sensitive keys are unaffected by the bare-`key` exception.
    expect(redactSnippet('const apiKey = "Access-Control-Allow-Origin-Synthetic";')).not.toContain(
      "Access-Control-Allow-Origin-Synthetic",
    );
  });

  it("redacts long single-line snippets in linear time (Phase 4 ReDoS guard)", () => {
    // Regression: minified-line snippets took 1–81 s (per-match line rescans,
    // key matching restarted after every `.` / `-`, overlapping regex classes).
    const repeat = (unit: string, length = 200_000): string => unit.repeat(Math.ceil(length / unit.length));
    const adversarial = [
      repeat("token=a "),
      repeat("x-api-key: "),
      repeat("apiKey: string | "),
      repeat("a."),
      repeat("a-"),
      repeat("Ab9_-xYz"),
      repeat("--token=x "),
      repeat('"token":'),
      repeat(";Password="),
      repeat("&token="),
      "A".repeat(200_000) + "=x",
      'password = "x a' + "'".repeat(100_000) + '!x"',
      "Zq8_" + "kR3-pW9_xT2-mN7_".repeat(6_000) + "1234567890".repeat(10_000) + "x",
    ];
    for (const input of adversarial) {
      const started = performance.now();
      redactSnippet(input);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });

  it("still masks assignments after long same-line or preceding-line content", () => {
    expect(redactSnippet("a.".repeat(100_000) + 'apiKey = "syntheticDottedKey99"')).toMatch(/apiKey = "synt\*\*\*\*ey99"$/);
    expect(redactSnippet("x=1 ".repeat(50_000) + 'API_SECRET="synthetic_secret_value_99"')).toMatch(
      /API_SECRET="synt\*\*\*\*e_99"$/,
    );
    // Config-line detection (whole value, including `;` and `)`) survives a long previous line.
    expect(redactSnippet("x".repeat(300) + "\nTOKEN=abc;def)ghi123")).toMatch(/\nTOKEN=abc;\*\*\*\*i123$/);
    expect(redactSnippet("1.https://user:syntheticDotPass1@host/x")).toBe("1.https://user:synt****ass1@host/x");
    expect(redactSnippet("obj?.token = 'syntheticObjTok99'")).toBe("obj?.token = 'synt****ok99'");
    expect(redactSnippet("--api-key=syntheticFlagValue1")).toBe("--api-key=synt****lue1");
    expect(redactSnippet('os.environ[\\"API_KEY\\"] = \\"syntheticEsc12345\\"')).toBe(
      'os.environ[\\"API_KEY\\"] = \\"synt****2345\\"',
    );
  });

  it("is idempotent and handles empty or non-string inputs safely", () => {
    const sample = 'OPENAI_API_KEY=sk-proj-SYNTHETIC0000111122223333 JWT="eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SYNTHETIC_SIG_0000"';
    const once = redactSnippet(sample);
    const twice = redactSnippet(once);
    expect(twice).toBe(once);

    expect(redactSnippet("")).toBe("");
    expect(redactSnippet(undefined as unknown as string)).toBe("");
  });
});
