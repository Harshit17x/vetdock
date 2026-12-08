/**
 * Synthetic fixture builders for Phase 4 regression tests. Every value is a
 * deliberately fake, non-functional placeholder built at test time.
 */

/** A structurally valid but unsigned JWT with the given claims (signature is base64url("synthetic-signature-fixture")). */
export function syntheticJwt(claims: Record<string, unknown>): string {
  const enc = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signature = Buffer.from("synthetic-signature-fixture").toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc(claims)}.${signature}`;
}

/** Shape-valid Google browser key (AIza + 35 chars), not a real credential. */
export const SYNTHETIC_GOOGLE_BROWSER_KEY = ("AIza" + "SyB1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6R7s8T9").slice(0, 39);

/** 64-char patterned hex string standing in for an `openssl rand -hex 32` secret. */
export const SYNTHETIC_HEX_SECRET = "9f8a7b6c5d4e3f2a1b0c".repeat(4).slice(0, 64);
