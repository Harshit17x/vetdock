// Synthetic VetDock test fixture — intentionally insecure Next.js App Router API route.
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

const db = {
  async query(_sql: string): Promise<{ rowCount: number }> {
    return { rowCount: 1 };
  },
};

export async function POST(request: Request): Promise<Response> {
  // Flaw: DB write and command execution with zero authentication or authorization checks.
  const body = (await request.json()) as { id?: string; role?: string; diagnosticFlag?: string };
  const id = body.id ?? "0";
  const role = body.role ?? "admin";

  // Flaw: raw SQL template-literal interpolation.
  await db.query(`UPDATE users SET role = '${role}' WHERE id = ${id}`);

  // Flaw: child_process.exec with interpolated user input.
  if (body.diagnosticFlag) {
    await execAsync(`echo ${body.diagnosticFlag}`);
  }

  return Response.json({ ok: true, updatedId: id });
}

export async function DELETE(request: Request): Promise<Response> {
  // Flaw: unauthenticated DELETE handler with raw SQL template-literal interpolation.
  const url = new URL(request.url);
  const id = url.searchParams.get("id") ?? "0";

  await db.query(`DELETE FROM users WHERE id = ${id}`);

  return Response.json({ ok: true, deletedId: id });
}
