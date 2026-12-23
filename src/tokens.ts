import { createHash, createHmac, timingSafeEqual } from "node:crypto";

type Access = { artifactId: string; version: number; write: boolean };
// Artifacts can read their grant, so it has no slug, which is the permanent link.
export type Grant = Access & { slugHash: string; expires: number }; // epoch seconds

const DAY_S = 86_400;
export const SESSION_SECONDS = 30 * DAY_S;

export const digest = (value: string) => createHash("sha256").update(value).digest();
export const slugHash = (slug: string) => digest(slug).toString("base64url");
const mac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("base64url");
const seconds = (now: Date) => Math.floor(now.getTime() / 1000);

function sign(secret: string, purpose: "grant" | "session", payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${mac(secret, `${purpose}:${body}`)}`;
}

function open(
  secret: string,
  purpose: "grant" | "session",
  token: string,
  now: Date,
): Record<string, unknown> | null {
  const dot = token.indexOf(".");
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(mac(secret, `${purpose}:${body}`));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload: Record<string, unknown> | null = JSON.parse(Buffer.from(body, "base64url").toString());
    return typeof payload?.expires === "number" && seconds(now) < payload.expires ? payload : null;
  } catch {
    return null;
  }
}

// Expiry counts in whole days, so a page reloaded the same day keeps its URLs and the browser cache.
export function signGrant(secret: string, g: Access & { slug: string }, now = new Date()): string {
  const { artifactId, slug, version, write } = g;
  const expires = (Math.floor(seconds(now) / DAY_S) + 2) * DAY_S;
  return sign(secret, "grant", { artifactId, slugHash: slugHash(slug), version, write, expires });
}

export function verifyGrant(secret: string, token: string, now = new Date()): Grant | null {
  const payload = open(secret, "grant", token, now);
  if (!payload) return null;
  const { artifactId, slugHash, version, write, expires } = payload;
  if (typeof artifactId !== "string" || typeof slugHash !== "string") return null;
  if (!Number.isInteger(version) || typeof write !== "boolean") return null;
  return { artifactId, slugHash, version: version as number, write, expires: expires as number };
}

const passwordMac = (secret: string, password: string) => mac(secret, `password:${password}`);

export function signSession(secret: string, password: string, now = new Date()): string {
  const expires = seconds(now) + SESSION_SECONDS;
  return sign(secret, "session", { password: passwordMac(secret, password), expires });
}

export function verifySession(secret: string, password: string, token: string, now = new Date()): boolean {
  const payload = open(secret, "session", token, now);
  return payload?.password === passwordMac(secret, password);
}
