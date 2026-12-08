import { describe, expect, it } from "vitest";
import { vdApp002SupabaseRls } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const run = (...files: Parameters<typeof makeFile>[]) =>
  vdApp002SupabaseRls.run(makeCtx(files.map(([path, content]) => makeFile(path, content))));

describe("VD-APP-002 Phase 4 regressions", () => {
  describe("false positives fixed", () => {
    it("skips plain Postgres / Prisma migrations with no Supabase signal anywhere in the project", () => {
      const findings = run(
        ["prisma/migrations/20240101000000_init/migration.sql", 'CREATE TABLE "User" (id text PRIMARY KEY, email text);'],
        ["package.json", JSON.stringify({ dependencies: { "@prisma/client": "^5.0.0", pg: "^8.0.0" } })],
      );
      expect(findings).toEqual([]);
    });

    it("ignores tables outside the API-exposed public schema", () => {
      const findings = run([
        "supabase/migrations/001_private.sql",
        [
          "CREATE SCHEMA IF NOT EXISTS private;",
          "CREATE TABLE private.audit_events (id bigint PRIMARY KEY, payload jsonb);",
          'CREATE TABLE "internal"."jobs" (id bigint PRIMARY KEY);',
        ].join("\n"),
      ]);
      expect(findings).toEqual([]);
    });

    it("uses final migration state across files: DISABLE in 001 followed by ENABLE in 002 is safe", () => {
      const findings = run(
        ["supabase/migrations/001_init.sql", "CREATE TABLE users (id uuid PRIMARY KEY);\nALTER TABLE public.users DISABLE ROW LEVEL SECURITY;"],
        ["supabase/migrations/002_fix.sql", "ALTER TABLE users ENABLE ROW LEVEL SECURITY;"],
      );
      expect(findings).toEqual([]);
    });

    it("matches public.users and users as the same table and forgets dropped tables", () => {
      const findings = run([
        "supabase/migrations/001_init.sql",
        [
          "CREATE TABLE public.users (id uuid PRIMARY KEY);",
          "ALTER TABLE users ENABLE ROW LEVEL SECURITY;",
          "CREATE TABLE public.tmp_import (id int);",
          "DROP TABLE IF EXISTS public.tmp_import CASCADE;",
        ].join("\n"),
      ]);
      expect(findings).toEqual([]);
    });

    it("parses dollar-quoted bodies: an apostrophe inside $$…$$ no longer swallows the ENABLE statement", () => {
      const findings = run([
        "supabase/migrations/001_notes.sql",
        [
          "CREATE TABLE public.notes (id uuid PRIMARY KEY, body text);",
          "COMMENT ON TABLE public.notes IS $$User's private notes; one row per note$$;",
          "CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $fn$",
          "BEGIN",
          "  NEW.body := coalesce(NEW.body, 'it''s empty');",
          "  RETURN NEW;",
          "END;",
          "$fn$;",
          "ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;",
        ].join("\n"),
      ]);
      expect(findings).toEqual([]);
    });

    it("ignores read-only public SELECT policies on non-sensitive tables, RESTRICTIVE policies, and authenticated reads", () => {
      const findings = run([
        "supabase/migrations/002_policies.sql",
        [
          "CREATE TABLE public.profiles (id uuid PRIMARY KEY);",
          "ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;",
          'CREATE POLICY "Public profiles are viewable by everyone." ON public.profiles FOR SELECT USING (true);',
          'CREATE POLICY "deny_by_default" ON public.profiles AS RESTRICTIVE FOR ALL TO anon USING (true);',
          "CREATE TABLE public.invoices (id uuid PRIMARY KEY, owner uuid);",
          "ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;",
          'CREATE POLICY "signed_in_read" ON public.invoices FOR SELECT TO authenticated USING (true);',
          'CREATE POLICY "owner_update" ON public.invoices FOR UPDATE TO authenticated USING (auth.uid() = owner);',
        ].join("\n"),
      ]);
      expect(findings).toEqual([]);
    });
  });

  describe("detection gaps closed and severities calibrated", () => {
    it("flags anon SELECT USING (true) on sensitive tables at high severity", () => {
      const findings = run([
        "supabase/migrations/003_leak.sql",
        [
          "CREATE TABLE public.invoices (id uuid PRIMARY KEY);",
          "ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;",
          'CREATE POLICY "read_all_invoices" ON public.invoices FOR SELECT TO anon USING (true);',
          "CREATE TABLE public.user_sessions (id uuid PRIMARY KEY);",
          "ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;",
          'CREATE POLICY "read_sessions" ON public.user_sessions FOR SELECT USING (true);',
        ].join("\n"),
      ]);
      expect(findings.map((f) => [f.line, f.severity])).toEqual([
        [3, "high"],
        [6, "high"],
      ]);
    });

    it("flags authenticated UPDATE/DELETE/ALL with USING (true) (any signed-in user can modify every row)", () => {
      const findings = run([
        "supabase/migrations/004_idor.sql",
        [
          "CREATE TABLE public.posts (id uuid PRIMARY KEY, owner uuid);",
          "ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;",
          'CREATE POLICY "edit_any" ON public.posts FOR UPDATE TO authenticated USING (true);',
          'CREATE POLICY "delete_any" ON public.posts FOR DELETE TO authenticated USING (true);',
        ].join("\n"),
      ]);
      expect(findings).toHaveLength(2);
      expect(findings.every((f) => f.severity === "high")).toBe(true);
    });

    it("reports anon INSERT WITH CHECK (true) at medium and anon ALL at critical", () => {
      const findings = run([
        "supabase/migrations/005_anon.sql",
        [
          "CREATE TABLE public.waitlist (email text);",
          "ALTER TABLE public.waitlist ENABLE ROW LEVEL SECURITY;",
          'CREATE POLICY "join_waitlist" ON public.waitlist FOR INSERT TO anon WITH CHECK (true);',
          'CREATE POLICY "anon_everything" ON public.waitlist FOR ALL TO anon USING (true);',
        ].join("\n"),
      ]);
      expect(findings.map((f) => f.severity)).toEqual(["medium", "critical"]);
    });

    it("re-flags a table whose RLS is disabled by a later migration, once, at the DISABLE statement", () => {
      const findings = run(
        ["supabase/migrations/001_init.sql", "CREATE TABLE public.orders (id uuid PRIMARY KEY);\nALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;"],
        ["supabase/migrations/003_oops.sql", "-- temporary debugging\nALTER TABLE public.orders DISABLE ROW LEVEL SECURITY;"],
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]?.file).toBe("supabase/migrations/003_oops.sql");
      expect(findings[0]?.line).toBe(2);
    });

    it("detects Supabase projects from package.json even when migrations live outside supabase/", () => {
      const findings = run(
        ["db/migrations/001.sql", "CREATE TABLE public.customers (id uuid PRIMARY KEY);"],
        ["package.json", JSON.stringify({ dependencies: { "@supabase/supabase-js": "^2.0.0" } })],
      );
      expect(findings).toHaveLength(1);
    });
  });
});
