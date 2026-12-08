import { describe, expect, it } from "vitest";
import { vdApp001ExposedSecrets } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";
import { SYNTHETIC_GOOGLE_BROWSER_KEY, SYNTHETIC_HEX_SECRET, syntheticJwt } from "./fixtures.js";

const run = (...args: Parameters<typeof makeCtx>) => vdApp001ExposedSecrets.run(makeCtx(...args));

describe("VD-APP-001 Phase 4 regressions", () => {
  describe("false positives fixed", () => {
    it("ignores documentation placeholders in tracked .env.example templates", () => {
      const example = makeFile(
        ".env.example",
        [
          "OPENAI_API_KEY=sk-your-openai-api-key-here",
          `STRIPE_SECRET_KEY=${"sk_" + "live_"}${"x".repeat(24)}`,
          "DATABASE_URL=postgresql://postgres:postgres@localhost:5432/app_dev",
          "JWT_SECRET=<generate-with-openssl-rand-hex-32>",
          "SUPABASE_SERVICE_ROLE_KEY=...",
          "WEBHOOK_SECRET=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ].join("\n"),
      );
      expect(run([example], new Set([".env.example"]))).toEqual([]);
    });

    it("does not flag public-by-design client keys (Supabase anon JWT, Firebase web key, app URL)", () => {
      const env = makeFile(
        ".env",
        [
          "NEXT_PUBLIC_APP_URL=https://app.vetdock.invalid",
          `NEXT_PUBLIC_SUPABASE_ANON_KEY=${syntheticJwt({ iss: "supabase", ref: "canaryref", role: "anon" })}`,
          `NEXT_PUBLIC_SUPABASE_API_KEY=${syntheticJwt({ iss: "supabase", ref: "canaryref", role: "anon" })}`,
          `NEXT_PUBLIC_FIREBASE_API_KEY=${SYNTHETIC_GOOGLE_BROWSER_KEY}`,
        ].join("\n"),
      );
      const firebase = makeFile(
        "src/lib/firebase.ts",
        [
          "export const firebaseConfig = {",
          `  apiKey: "${SYNTHETIC_GOOGLE_BROWSER_KEY}",`,
          '  authDomain: "vetdock-canary.firebaseapp.com",',
          '  projectId: "vetdock-canary",',
          "};",
        ].join("\n"),
      );
      expect(run([env, firebase])).toEqual([]);
    });

    it("does not flag UUIDs, Tailwind classes, hashes, or label-like identifiers under secret-sounding names", () => {
      const ts = makeFile(
        "src/ui/tokens.ts",
        [
          'export const apiSecret = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";',
          'export const tokenVariant = "data-[state=open]:bg-slate-900/80-hover:ring-2-ring-offset-4";',
          `export const SESSION_SECRET_SHA256 = "${SYNTHETIC_HEX_SECRET}";`,
          `export const tokenHash = "${SYNTHETIC_HEX_SECRET}";`,
          'export const apiKeyHeaderName = "X-Vetdock-Api-Key-Q9w8E7r6";',
          'export const authTokenStorageKey = "vetdock.auth.token.v2.Q9w8E7r6T5y4";',
        ].join("\n"),
      );
      const env = makeFile(".env", `GIT_COMMIT_SHA=${SYNTHETIC_HEX_SECRET.slice(0, 40)}\nTOKEN_HASH=${SYNTHETIC_HEX_SECRET}\n`);
      expect(run([ts, env])).toEqual([]);
    });

    it("does not scan secret values in an untracked, git-ignored .env.local inside a git repository", () => {
      const local = makeFile(".env.local", `STRIPE_SECRET_KEY=${"sk_" + "live_" + "9f8a7b6c5d4e3f2a1b0c9d8e"}\nWEBHOOK_SECRET=${SYNTHETIC_HEX_SECRET}\n`);
      const tracked = makeFile("src/index.ts", "export {};");
      expect(run([local, tracked], new Set(["src/index.ts"]))).toEqual([]);
    });

    it("ignores the publicly documented supabase-demo local development service_role key", () => {
      const compose = makeFile(
        "docker/supabase.ts",
        `export const localServiceKey = "${syntheticJwt({ iss: "supabase-demo", role: "service_role" })}";`,
      );
      expect(run([compose])).toEqual([]);
    });
  });

  describe("detection gaps closed", () => {
    it("flags a hardcoded Supabase service_role JWT regardless of the variable name", () => {
      const ts = makeFile(
        "src/lib/admin.ts",
        `export const admin = createClient(url, "${syntheticJwt({ iss: "supabase", ref: "canaryref", role: "service_role" })}");`,
      );
      const findings = run([ts]);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.why).toContain("service_role");
    });

    it("flags provider API keys and EXPO_PUBLIC_/NUXT_PUBLIC_ prefixes as client-exposed", () => {
      const env = makeFile(
        ".env",
        [
          "NEXT_PUBLIC_OPENAI_API_KEY=",
          "VITE_ANTHROPIC_API_KEY=",
          "EXPO_PUBLIC_STRIPE_SECRET_KEY=",
          "NUXT_PUBLIC_RESEND_API_KEY=",
        ].join("\n"),
      );
      expect(run([env])).toHaveLength(4);
    });

    it("still reports client-exposed sensitive names from an untracked .env.local (they are bundled at build time)", () => {
      const local = makeFile(".env.local", "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY=\nPORT=3000\n");
      const tracked = makeFile("src/index.ts", "export {};");
      const findings = run([local, tracked], new Set(["src/index.ts"]));
      expect(findings).toHaveLength(1);
      expect(findings[0]?.line).toBe(1);
    });

    it("flags 32+ char hex secrets under sensitive keys (hex tops out below the 4.2-bit entropy floor)", () => {
      const env = makeFile(".env", `WEBHOOK_SECRET=${SYNTHETIC_HEX_SECRET}\n`);
      const ts = makeFile("src/config.ts", `export const sessionSecret = "${SYNTHETIC_HEX_SECRET.slice(0, 48)}";`);
      expect(run([env, ts])).toHaveLength(2);
    });
  });
});
