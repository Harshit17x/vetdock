import { describe, expect, it } from "vitest";
import { vdApp003UnauthApiRoute } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const route = (path: string, ...lines: string[]) => makeFile(path, lines.join("\n"));
const run = (...files: ReturnType<typeof makeFile>[]) => vdApp003UnauthApiRoute.run(makeCtx(files));

describe("VD-APP-003 Phase 4 regressions", () => {
  describe("auth helpers recognized (previous false positives)", () => {
    it("recognizes jwt.verify, constructEventAsync, verifyIdToken, and chained supabase.auth.getUser()", () => {
      const findings = run(
        route(
          "src/server/items.ts",
          'router.post("/items", async (req, res) => {',
          '  const claims = jwt.verify(req.headers.authorization?.slice(7) ?? "", process.env.JWT_PUBLIC_KEY);',
          "  await prisma.item.create({ data: { owner: claims.sub } });",
          "  res.json({ ok: true });",
          "});",
        ),
        route(
          "src/app/api/webhooks/stripe/route.ts",
          "export async function POST(req: Request) {",
          "  const event = await stripe.webhooks.constructEventAsync(await req.text(), sig, secret);",
          "  await prisma.order.update({ where: { id: event.id }, data: { paid: true } });",
          "  return Response.json({ received: true });",
          "}",
        ),
        route(
          "src/app/api/notes/route.ts",
          "export async function POST(req: Request) {",
          "  const { data: { user } } = await (await createClient()).auth.getUser();",
          "  if (!user) return new Response(null, { status: 401 });",
          '  await supabase.from("notes").insert({ owner: user.id });',
          "  return Response.json({ ok: true });",
          "}",
        ),
        route(
          "pages/api/admin/ban.ts",
          "export default async function handler(req, res) {",
          "  const decoded = await admin.auth().verifyIdToken(req.headers.authorization);",
          "  await db.collection('users').doc(req.body.uid).update({ banned: true });",
          "  res.json({ ok: true, by: decoded.uid });",
          "}",
        ),
      );
      expect(findings).toEqual([]);
    });

    it("recognizes session helpers (Kinde, Lucia validateRequest, getCurrentUser) and Vercel cron secret checks", () => {
      const findings = run(
        route(
          "src/app/api/projects/route.ts",
          "export async function POST() {",
          "  const { getUser } = getKindeServerSession();",
          "  await prisma.project.create({ data: {} });",
          "  return Response.json({});",
          "}",
          "export async function DELETE() {",
          "  const { user } = await validateRequest();",
          "  if (!user) return new Response(null, { status: 401 });",
          "  await prisma.project.deleteMany({});",
          "  return Response.json({});",
          "}",
          "export async function PUT() {",
          "  const me = await getCurrentUser();",
          "  await prisma.project.update({ where: { owner: me.id }, data: {} });",
          "  return Response.json({});",
          "}",
        ),
        route(
          "src/app/api/cron/cleanup/route.ts",
          "export async function POST(request: Request) {",
          '  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {',
          "    return new Response('Unauthorized', { status: 401 });",
          "  }",
          "  await prisma.session.deleteMany({ where: { expired: true } });",
          "  return Response.json({ ok: true });",
          "}",
        ),
      );
      expect(findings).toEqual([]);
    });

    it("recognizes Fastify preHandler / addHook auth and Hono jwt() middleware", () => {
      const findings = run(
        route(
          "src/server/fastify.ts",
          'fastify.post("/orders", { preHandler: [fastify.authenticate] }, async (req) => {',
          "  await prisma.order.create({ data: req.body });",
          "});",
        ),
        route(
          "src/server/admin.ts",
          'admin.addHook("onRequest", admin.authenticate);',
          'admin.post("/purge", async () => { await prisma.log.deleteMany({}); });',
        ),
        route(
          "src/server/hono.ts",
          'app.post("/posts", jwt({ secret: process.env.JWT_SECRET }), async (c) => {',
          "  await db.insert(posts).values(await c.req.json());",
          "  return c.json({ ok: true });",
          "});",
        ),
      );
      expect(findings).toEqual([]);
    });
  });

  describe("non-writes no longer treated as writes", () => {
    it("ignores LLM completions, GraphQL client.query, crypto hash.update, and read-only interpolated SELECT", () => {
      const findings = run(
        route(
          "src/app/api/chat/route.ts",
          "export async function POST(req: Request) {",
          "  const { messages } = await req.json();",
          '  const out = await openai.chat.completions.create({ model: "gpt-x", messages });',
          "  const ack = await anthropic.messages.create({ max_tokens: 64, messages });",
          "  return Response.json({ out, ack });",
          "}",
        ),
        route(
          "src/app/api/search/route.ts",
          "export async function POST(req: Request) {",
          "  const { term, id } = await req.json();",
          "  const gql = await client.query({ query: SEARCH_ITEMS, variables: { term } });",
          "  const rows = await db.query(`SELECT * FROM posts WHERE id = ${id}`);",
          '  const hash = crypto.createHash("sha256");',
          "  hash.update(term);",
          '  return Response.json({ gql, rows, etag: hash.digest("hex") });',
          "}",
        ),
      );
      expect(findings).toEqual([]);
    });
  });

  describe("public endpoints and test files skipped", () => {
    it("skips versioned and nested public auth / probe endpoints and test files", () => {
      const write = "await prisma.user.create({ data: {} });";
      const findings = run(
        route("src/app/api/v1/register/route.ts", `export async function POST() { ${write} return Response.json({}); }`),
        route("src/app/api/reset-password/route.ts", `export async function POST() { ${write} return Response.json({}); }`),
        route("pages/api/healthz.ts", `export default async function handler(req, res) { ${write} res.end(); }`),
        route("src/server/auth-routes.ts", `router.post("/api/v1/auth/magic-link", async (req, res) => { ${write} res.end(); });`),
        route("src/server/__tests__/routes.test.ts", `app.post("/api/admin/reset", async (req, res) => { ${write} res.end(); });`),
      );
      expect(findings).toEqual([]);
    });

    it("still flags routes whose names merely contain public words (e.g. /api/orders/[id]/status, /api/admin/auth-settings)", () => {
      const findings = run(
        route(
          "src/app/api/admin/auth-settings/route.ts",
          "export async function POST() { await prisma.setting.update({ where: { id: 1 }, data: {} }); return Response.json({}); }",
        ),
        route(
          "src/app/api/orders/[id]/status/route.ts",
          "export async function PATCH() { await prisma.order.update({ where: { id: 1 }, data: {} }); return Response.json({}); }",
        ),
      );
      expect(findings).toHaveLength(2);
    });
  });

  describe("detection gaps closed", () => {
    it("flags chained Supabase writes, Firebase addDoc, Mongo insertOne, and `export const POST = handler`", () => {
      const findings = run(
        route(
          "src/app/api/comments/route.ts",
          "export async function POST(req: Request) {",
          '  await supabase.from("comments").insert(await req.json());',
          "  return Response.json({ ok: true });",
          "}",
        ),
        route(
          "src/app/api/feedback/route.ts",
          "async function handler(req: Request) {",
          '  await addDoc(collection(db, "feedback"), await req.json());',
          "  return Response.json({ ok: true });",
          "}",
          "export const POST = handler;",
        ),
        route(
          "src/server/mongo.ts",
          'app.post("/api/events", async (req, res) => {',
          '  await mongo.db("app").collection("events").insertOne(req.body);',
          "  res.json({ ok: true });",
          "});",
        ),
      );
      expect(findings).toHaveLength(3);
      expect(findings.every((f) => f.severity === "high")).toBe(true);
    });

    it("downgrades to medium (not suppress) when auth may be enforced by Next.js middleware or another file's app.use()", () => {
      const nextFindings = run(
        route("middleware.ts", 'export default clerkMiddleware();', 'export const config = { matcher: ["/api/(.*)"] };'),
        route(
          "src/app/api/admin/route.ts",
          "export async function POST() { await prisma.user.deleteMany({}); return Response.json({}); }",
        ),
      );
      expect(nextFindings).toHaveLength(1);
      expect(nextFindings[0]?.severity).toBe("medium");
      expect(nextFindings[0]?.why).toContain("middleware");

      const expressFindings = run(
        route("src/server/app.ts", 'app.use("/api", requireAuth, apiRouter);'),
        route("src/server/routes/users.ts", 'apiRouter.post("/users", async (req, res) => { await prisma.user.create({ data: req.body }); res.end(); });'),
      );
      expect(expressFindings).toHaveLength(1);
      expect(expressFindings[0]?.severity).toBe("medium");
    });
  });
});
