import { describe, expect, it } from "vitest";
import { vdApp002SupabaseRls } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-APP-002 supabase-rls", () => {
  it("flags CREATE TABLE lacking ENABLE ROW LEVEL SECURITY and explicit DISABLE ROW LEVEL SECURITY", () => {
    const sql = makeFile(
      "supabase/migrations/001_init.sql",
      [
        "CREATE TABLE public.invoices (id uuid PRIMARY KEY, total integer);",
        "CREATE TABLE public.audit_logs (id uuid PRIMARY KEY);",
        "ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;",
        "ALTER TABLE public.audit_logs DISABLE ROW LEVEL SECURITY;",
      ].join("\n"),
    );

    const findings = vdApp002SupabaseRls.run(makeCtx([sql]));
    // One finding per unprotected table: invoices (never enabled) and audit_logs
    // (reported once, at the DISABLE statement that leaves it unprotected).
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.line).sort()).toEqual([1, 4]);
    expect(findings.every((f) => f.ruleId === "VD-APP-002" && f.severity === "critical")).toBe(true);
  });

  it("flags overly permissive write policies for anon or public with USING(true) or WITH CHECK(true)", () => {
    const sql = makeFile(
      "supabase/migrations/002_policies.sql",
      [
        "CREATE TABLE public.profiles (id uuid PRIMARY KEY);",
        "ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;",
        'CREATE POLICY "anon_all" ON public.profiles FOR ALL TO anon USING (true) WITH CHECK (true);',
        'CREATE POLICY "public_insert" ON public.profiles FOR INSERT TO public WITH CHECK (true);',
        'CREATE POLICY "default_public_update" ON public.profiles FOR UPDATE USING (true);',
      ].join("\n"),
    );

    const findings = vdApp002SupabaseRls.run(makeCtx([sql]));
    expect(findings).toHaveLength(3);
  });

  it("does not flag tables whose RLS is enabled in a later migration file", () => {
    const m1 = makeFile(
      "supabase/migrations/001_tables.sql",
      "CREATE TABLE IF NOT EXISTS invoices (id uuid PRIMARY KEY);",
    );
    const m2 = makeFile(
      "supabase/migrations/002_rls.sql",
      "ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;",
    );

    const findings = vdApp002SupabaseRls.run(makeCtx([m1, m2]));
    expect(findings).toEqual([]);
  });

  it("does not flag read-only public SELECT policies or authenticated user-scoped write policies", () => {
    const sql = makeFile(
      "supabase/migrations/003_safe.sql",
      [
        "-- CREATE TABLE ignored_in_comment (id int);",
        "CREATE TABLE public.posts (id uuid PRIMARY KEY, user_id uuid NOT NULL);",
        "ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;",
        'CREATE POLICY "public_read_posts" ON public.posts FOR SELECT TO anon USING (true);',
        'CREATE POLICY "owner_manage_posts" ON public.posts FOR ALL TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);',
      ].join("\n"),
    );

    const findings = vdApp002SupabaseRls.run(makeCtx([sql]));
    expect(findings).toEqual([]);
  });
});
