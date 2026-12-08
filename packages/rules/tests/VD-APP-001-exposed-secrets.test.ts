import { describe, expect, it } from "vitest";
import { vdApp001ExposedSecrets } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-APP-001 exposed-secrets", () => {
  it("flags git-tracked .env, .env.local, and .env.production files", () => {
    const files = [
      makeFile(".env", "PORT=3000\n"),
      makeFile("apps/web/.env.local", "APP_ENV=local\n"),
      makeFile(".env.production", "NODE_ENV=production\n"),
    ];
    const tracked = new Set(files.map((f) => f.path));

    const findings = vdApp001ExposedSecrets.run(makeCtx(files, tracked));
    expect(findings.map((f) => f.file)).toEqual([".env", "apps/web/.env.local", ".env.production"]);
    for (const f of findings) {
      expect(f.ruleId).toBe("VD-APP-001");
      expect(f.severity).toBe("critical");
      expect(f.why.length).toBeGreaterThan(10);
      expect(f.remediation.length).toBeGreaterThan(10);
    }
  });

  it("flags client-exposed NEXT_PUBLIC_/VITE_/PUBLIC_/REACT_APP_ sensitive env vars", () => {
    const envFile = makeFile(
      ".env.sample",
      [
        "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE=placeholder",
        "VITE_ADMIN_TOKEN=placeholder",
        "PUBLIC_DATABASE_URL=placeholder",
        "REACT_APP_JWT_SECRET=placeholder",
      ].join("\n"),
    );
    const tsFile = makeFile(
      "src/lib/client.ts",
      'export const key = process.env.NEXT_PUBLIC_API_SECRET ?? import.meta.env.VITE_PRIVATE_KEY;',
    );

    const findings = vdApp001ExposedSecrets.run(makeCtx([envFile, tsFile]));
    expect(findings).toHaveLength(6);
  });

  it("flags high-confidence secret key patterns and high-entropy assignments", () => {
    const stripeLive = "sk_" + "live_" + "9f8a7b6c5d4e3f2a1b0c9d8e";
    const ghToken = "ghp_" + "A9bC8dE7fG6hJ5kL4mN3pQ2rS1tU";
    const entropyToken = "q8W3eR7tY2uI9oP4aS6dF1gH5jK0lZ";

    const tsFile = makeFile(
      "src/payments.ts",
      [
        `export const stripeKey = "${stripeLive}";`,
        `const apiSecret = "${entropyToken}";`,
      ].join("\n"),
    );
    const envFile = makeFile(".env", `GITHUB_TOKEN=${ghToken}\n`);

    const findings = vdApp001ExposedSecrets.run(makeCtx([tsFile, envFile]));
    expect(findings).toHaveLength(3);
  });

  it("does not flag git-tracked .env.example/.env.sample/.env.template or untracked .env with safe values", () => {
    const files = [
      makeFile(".env.example", "NEXT_PUBLIC_SUPABASE_URL=https://example.supabase.co\nAPI_SECRET=changeme\n"),
      makeFile(".env.sample", "OPENAI_API_KEY=your_api_key_here\n"),
      makeFile(".env.template", "AUTH_SECRET=xxxx_placeholder_xxxx\n"),
      makeFile(".env.local", "PORT=3000\nNEXT_PUBLIC_APP_NAME=VetDock\n"),
    ];
    const tracked = new Set([".env.example", ".env.sample", ".env.template"]);

    const findings = vdApp001ExposedSecrets.run(makeCtx(files, tracked));
    expect(findings).toEqual([]);
  });

  it("does not flag safe public env vars, placeholders, or Supabase anon keys", () => {
    const tsFile = makeFile(
      "src/config.ts",
      [
        "export const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;",
        "export const viteTitle = import.meta.env.VITE_APP_TITLE;",
        'export const dummyKey = "changeme";',
        'export const templateKey = "your_api_key_example_000";',
        'export const NEXT_PUBLIC_SUPABASE_ANON_KEY = "vetdock_test_anon_1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d";',
      ].join("\n"),
    );

    const findings = vdApp001ExposedSecrets.run(makeCtx([tsFile]));
    expect(findings).toEqual([]);
  });
});
