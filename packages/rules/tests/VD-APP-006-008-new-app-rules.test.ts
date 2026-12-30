import { describe, expect, it } from "vitest";
import {
  collectDeclaredDependencies,
  editDistance,
  typosquatTarget,
  vdApp003UnauthApiRoute,
  vdApp006TyposquatDependency,
  vdApp007OpenFirebaseRules,
  vdApp008UnsignedPaymentWebhook,
} from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-APP-006 typosquat dependency", () => {
  it("computes edit distance with transpositions", () => {
    expect(editDistance("axios", "axois", 2)).toBe(1);
    expect(editDistance("lodash", "lodahs", 2)).toBe(1);
    expect(editDistance("express", "fastify", 2)).toBe(3);
  });

  it("flags lookalikes of popular npm and PyPI packages", () => {
    expect(typosquatTarget("npm", "expres")).toBe("express");
    expect(typosquatTarget("npm", "reactdom")).toBe("react-dom");
    expect(typosquatTarget("npm", "lodahs")).toBe("lodash");
    expect(typosquatTarget("pypi", "reqeusts")).toBe("requests");
    expect(typosquatTarget("pypi", "beautifulsoup5")).toBe("beautifulsoup4");
  });

  it("leaves real packages and known neighbors alone", () => {
    for (const name of ["express", "react-dom", "preact", "openapi", "colors", "zod", "@scope/thing", "left-pad"]) {
      expect(typosquatTarget("npm", name)).toBeNull();
    }
    for (const name of ["requests", "Flask", "python_dotenv", "scikit_learn", "pydantic"]) {
      expect(typosquatTarget("pypi", name)).toBeNull();
    }
  });

  it("reads package.json, requirements.txt and pyproject.toml", () => {
    const files = [
      makeFile(
        "package.json",
        JSON.stringify({ dependencies: { expres: "^4.0.0", react: "^19", local: "file:../x", alias: "npm:lodahs@^1" } }, null, 2),
      ),
      makeFile("api/requirements.txt", "flask==3.0\nreqeusts>=2  # typo\n-e .\ngit+https://x/y.git\n"),
      makeFile("pyproject.toml", '[project]\nname = "x"\ndependencies = [\n  "fastapi>=0.1",\n  "pydnatic",\n]\n'),
    ];
    const deps = collectDeclaredDependencies(files);
    expect(deps.map((d) => d.name).sort()).toEqual(["expres", "fastapi", "flask", "lodahs", "pydnatic", "react", "reqeusts"]);

    const findings = vdApp006TyposquatDependency.run(makeCtx(files));
    expect(findings.map((f) => f.meta?.["package"]).sort()).toEqual(["expres", "lodahs", "pydnatic", "reqeusts"]);
    expect(findings.find((f) => f.meta?.["package"] === "reqeusts")?.line).toBe(2);
  });
});

describe("VD-APP-007 open Firebase rules", () => {
  it("flags test-mode and if-true rules, ignores public reads of one collection", () => {
    const firestore = makeFile(
      "firestore.rules",
      [
        "rules_version = '2';",
        "service cloud.firestore {",
        "  match /databases/{database}/documents {",
        "    match /posts/{postId} {",
        "      allow read: if true;",
        "      allow write: if request.auth != null;",
        "    }",
        "    match /{document=**} {",
        "      allow read, write: if request.time < timestamp.date(2030, 1, 1);",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
    const storage = makeFile(
      "storage.rules",
      "service firebase.storage {\n  match /b/{bucket}/o {\n    match /{allPaths=**} {\n      allow read, write;\n    }\n  }\n}\n",
    );
    const rtdb = makeFile("database.rules.json", '{\n  "rules": {\n    ".read": true,\n    ".write": true\n  }\n}\n');
    const findings = vdApp007OpenFirebaseRules.run(makeCtx([firestore, storage, rtdb]));
    expect(findings.map((f) => `${f.file}:${f.line}:${f.severity}`).sort()).toEqual([
      "database.rules.json:3:high",
      "database.rules.json:4:critical",
      "firestore.rules:9:critical",
      "storage.rules:4:critical",
    ]);
  });

  it("passes locked-down rules", () => {
    const safe = makeFile(
      "firestore.rules",
      "service cloud.firestore {\n  match /databases/{db}/documents {\n    match /users/{uid} {\n      allow read, write: if request.auth.uid == uid;\n    }\n  }\n}\n",
    );
    expect(vdApp007OpenFirebaseRules.run(makeCtx([safe]))).toHaveLength(0);
  });
});

describe("VD-APP-008 unsigned payment webhook", () => {
  it("flags a Stripe webhook that trusts the body", () => {
    const route = makeFile(
      "app/api/stripe/webhook/route.ts",
      [
        "export async function POST(req: Request) {",
        "  const event = await req.json();",
        '  if (event.type === "checkout.session.completed") {',
        "    await db.user.update({ where: { id: event.data.object.client_reference_id }, data: { pro: true } });",
        "  }",
        "  return Response.json({ ok: true });",
        "}",
      ].join("\n"),
    );
    const findings = vdApp008UnsignedPaymentWebhook.run(makeCtx([route]));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(3);
    expect(findings[0]?.severity).toBe("critical");
  });

  it("passes when the signature is verified (JS and Python)", () => {
    const js = makeFile(
      "app/api/stripe/webhook/route.ts",
      [
        "export async function POST(req: Request) {",
        "  const body = await req.text();",
        '  const event = stripe.webhooks.constructEvent(body, req.headers.get("stripe-signature")!, secret);',
        '  if (event.type === "checkout.session.completed") { /* ... */ }',
        "}",
      ].join("\n"),
    );
    const py = makeFile(
      "app/webhook.py",
      [
        '@app.post("/webhook")',
        "async def webhook(request: Request):",
        "    payload = await request.body()",
        '    event = stripe.Webhook.construct_event(payload, request.headers["stripe-signature"], secret)',
        '    if event["type"] == "invoice.paid":',
        "        pass",
      ].join("\n"),
    );
    expect(vdApp008UnsignedPaymentWebhook.run(makeCtx([js, py]))).toHaveLength(0);
  });
});

describe("VD-APP-003 Python routes", () => {
  it("flags FastAPI and Flask write handlers without auth", () => {
    const fastapi = makeFile(
      "app/main.py",
      [
        "from fastapi import FastAPI, Depends",
        "app = FastAPI()",
        "",
        '@app.post("/items")',
        "def create_item(item: Item, db: Session = Depends(get_db)):",
        "    db.add(Item(**item.dict()))",
        "    db.commit()",
        "    return item",
        "",
        '@app.delete("/items/{item_id}")',
        "def delete_item(item_id: int, user = Depends(get_current_user), db = Depends(get_db)):",
        "    db.delete(db.get(Item, item_id))",
        "    db.commit()",
        "",
        '@app.post("/auth/login")',
        "def login(body: Login, db = Depends(get_db)):",
        "    db.add(Session(user=body.user))",
        "",
        '@app.post("/search")',
        "def search(q: Query):",
        "    return run_search(q)",
      ].join("\n"),
    );
    const flask = makeFile(
      "server/app.py",
      [
        "from flask import Flask, request",
        "from flask_login import login_required",
        "app = Flask(__name__)",
        "",
        '@app.route("/posts", methods=["GET", "POST"])',
        "def posts():",
        "    post = Post(title=request.json['title'])",
        "    db.session.add(post)",
        "    db.session.commit()",
        "    return 'ok'",
        "",
        '@app.route("/admin/purge", methods=["DELETE"])',
        "@login_required",
        "def purge():",
        "    Post.query.delete()",
        "    db.session.commit()",
        "    return 'ok'",
      ].join("\n"),
    );
    const findings = vdApp003UnauthApiRoute.run(makeCtx([fastapi, flask]));
    expect(findings.map((f) => `${f.file}:${f.line}`).sort()).toEqual(["app/main.py:4", "server/app.py:5"]);
    expect(findings.every((f) => f.severity === "high")).toBe(true);
  });

  it("treats router-level auth dependencies as protection", () => {
    const routes = makeFile(
      "app/routes.py",
      [
        "router = APIRouter(prefix='/admin', dependencies=[Depends(require_admin)])",
        "",
        '@router.post("/users")',
        "def add_user(u: User, db = Depends(get_db)):",
        "    db.add(u)",
        "    db.commit()",
      ].join("\n"),
    );
    expect(vdApp003UnauthApiRoute.run(makeCtx([routes]))).toHaveLength(0);
  });
});
