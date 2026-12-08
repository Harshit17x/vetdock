import { describe, expect, it } from "vitest";
import { vdApp003UnauthApiRoute } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-APP-003 unauth-api-route", () => {
  it("flags unauthenticated Next.js App Router POST and DELETE handlers performing DB writes", () => {
    const route = makeFile(
      "src/app/api/admin/route.ts",
      [
        "export async function POST(req: Request) {",
        "  const body = await req.json();",
        "  await prisma.user.update({ where: { id: body.id }, data: { role: 'admin' } });",
        "  return Response.json({ ok: true });",
        "}",
        "export async function DELETE(req: Request) {",
        "  await db.query(`DELETE FROM users WHERE id = 1`);",
        "  return Response.json({ ok: true });",
        "}",
      ].join("\n"),
    );

    const findings = vdApp003UnauthApiRoute.run(makeCtx([route]));
    expect(findings).toHaveLength(2);
    expect(findings.every((f) => f.ruleId === "VD-APP-003" && f.severity === "high")).toBe(true);
  });

  it("flags unauthenticated Express and Pages API mutation handlers performing writes", () => {
    const expressFile = makeFile(
      "src/server/routes.ts",
      [
        'app.post("/api/billing/refund", async (req, res) => {',
        "  await stripe.refunds.create({ payment_intent: req.body.pi });",
        "  res.json({ ok: true });",
        "});",
      ].join("\n"),
    );
    const pagesFile = makeFile(
      "pages/api/users/delete.ts",
      [
        "export default async function handler(req, res) {",
        '  if (req.method === "DELETE") {',
        "    await prisma.user.delete({ where: { id: req.body.id } });",
        "  }",
        "  res.status(200).json({ ok: true });",
        "}",
      ].join("\n"),
    );

    const findings = vdApp003UnauthApiRoute.run(makeCtx([expressFile, pagesFile]));
    expect(findings).toHaveLength(2);
  });

  it("does not flag mutation handlers guarded by session auth, middleware, or webhook signature verification", () => {
    const appRoute = makeFile(
      "src/app/api/projects/route.ts",
      [
        "export async function POST(req: Request) {",
        "  const session = await getServerSession();",
        "  if (!session) return new Response('Unauthorized', { status: 401 });",
        "  await prisma.project.create({ data: { name: 'Demo' } });",
        "  return Response.json({ ok: true });",
        "}",
      ].join("\n"),
    );
    const webhookRoute = makeFile(
      "src/app/api/webhooks/stripe/route.ts",
      [
        "export async function POST(req: Request) {",
        "  const event = stripe.webhooks.constructEvent(await req.text(), 'sig', 'wh');",
        "  await prisma.subscription.update({ where: { id: event.id }, data: { active: true } });",
        "  return Response.json({ received: true });",
        "}",
      ].join("\n"),
    );
    const expressAuth = makeFile(
      "src/routes/items.ts",
      [
        'router.post("/items", requireAuth, async (req, res) => {',
        "  await prisma.item.create({ data: req.body });",
        "  res.json({ ok: true });",
        "});",
      ].join("\n"),
    );

    const findings = vdApp003UnauthApiRoute.run(makeCtx([appRoute, webhookRoute, expressAuth]));
    expect(findings).toEqual([]);
  });

  it("skips auth/login/signup/health endpoints and read-only POST search endpoints", () => {
    const files = [
      makeFile(
        "src/app/api/auth/callback/route.ts",
        "export async function POST() { await prisma.session.create({ data: {} }); return Response.json({}); }",
      ),
      makeFile(
        "src/app/api/login/route.ts",
        "export async function POST() { await prisma.session.create({ data: {} }); return Response.json({}); }",
      ),
      makeFile(
        "src/app/api/signup/route.ts",
        "export async function POST() { await prisma.user.create({ data: {} }); return Response.json({}); }",
      ),
      makeFile(
        "src/app/api/health/route.ts",
        "export async function POST() { await db.query('SELECT 1'); return Response.json({ ok: true }); }",
      ),
      makeFile(
        "src/app/api/search/route.ts",
        "export async function POST(req: Request) { const rows = await db.query('SELECT * FROM posts'); return Response.json(rows); }",
      ),
    ];

    const findings = vdApp003UnauthApiRoute.run(makeCtx(files));
    expect(findings).toEqual([]);
  });
});
