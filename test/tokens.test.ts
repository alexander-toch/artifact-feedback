import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { signGrant, signSession, slugHash, verifyGrant, verifySession } from "../src/tokens.ts";

const SECRET = "s".repeat(32);
const GRANT = { artifactId: "a1", slug: "slug", version: 3, write: false };
const { slug, ...REST } = GRANT;
const SIGNED = { ...REST, slugHash: slugHash(slug) };
const NOW = new Date("2026-12-22T10:00:00Z");
const at = (iso: string) => new Date(iso);

const forge = (purpose: string, json: string) => {
  const body = Buffer.from(json).toString("base64url");
  return `${body}.${createHmac("sha256", SECRET).update(`${purpose}:${body}`).digest("base64url")}`;
};

const garbage = [
  "",
  ".",
  "..",
  "a",
  "a.b",
  "é.ü",
  "%.%",
  "\u0000.\ud800",
  `${"a".repeat(100_000)}.${"b".repeat(100_000)}`,
  ".".repeat(100_000),
];

test("round trip", () => {
  const token = signGrant(SECRET, GRANT, NOW);
  expect(token).toMatch(/^[\w-]+\.[\w-]{43}$/);
  expect(verifyGrant(SECRET, token, NOW)).toEqual({ ...SIGNED, expires: Date.UTC(2026, 11, 24) / 1000 });
  expect(verifySession(SECRET, "pw", signSession(SECRET, "pw", NOW), NOW)).toBe(true);
});

test("a grant does not reveal the slug, which is the permanent link", () => {
  const permanent = "d_strpTwLJ-yVDQTLETdUA";
  const [payload] = signGrant(SECRET, { ...GRANT, slug: permanent }, NOW).split(".");
  expect(Buffer.from(payload, "base64url").toString()).not.toContain(permanent);
});

test("same inputs on the same UTC day give the same token", () => {
  const token = signGrant(SECRET, GRANT, at("2026-12-22T00:00:00.000Z"));
  const reordered = { write: false, version: 3, slug: "slug", artifactId: "a1" };
  expect(signGrant(SECRET, reordered, at("2026-12-22T23:59:59.999Z"))).toBe(token);
  expect(signGrant(SECRET, GRANT, at("2026-12-23T00:00:00.000Z"))).not.toBe(token);
});

test("a grant expires at the end of the next UTC day", () => {
  const token = signGrant(SECRET, GRANT, NOW);
  expect(verifyGrant(SECRET, token, at("2026-12-23T23:59:59.999Z"))).not.toBeNull();
  expect(verifyGrant(SECRET, token, at("2026-12-24T00:00:00.000Z"))).toBeNull();
});

test("a session lasts 30 days", () => {
  const token = signSession(SECRET, "pw", NOW);
  expect(verifySession(SECRET, "pw", token, at("2027-01-21T09:59:59Z"))).toBe(true);
  expect(verifySession(SECRET, "pw", token, at("2027-01-21T10:00:00Z"))).toBe(false);
});

test("expired, altered and foreign-secret tokens return null", () => {
  const token = signGrant(SECRET, GRANT, NOW);
  const [body, signature] = token.split(".");
  const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
  const altered = [
    `${flip(body, 5)}.${signature}`,
    `${body}.${flip(signature, 0)}`,
    `${body}.${flip(signature, signature.length - 1)}`,
    `${body}.${signature}x`,
    `${body}.${signature.slice(0, -1)}`,
    `${token}.${signature}`,
    body,
    ...garbage,
  ];
  for (const bad of altered) expect(verifyGrant(SECRET, bad, NOW)).toBeNull();
  expect(verifyGrant("x".repeat(32), token, NOW)).toBeNull();
  expect(verifyGrant(SECRET, token, at("2027-01-01T00:00:00Z"))).toBeNull();
});

describe("a signed payload of the wrong shape", () => {
  const expires = Date.UTC(2027, 0, 1) / 1000;
  const valid = { ...SIGNED, expires };

  test.each([
    "not json",
    "null",
    "1",
    '"text"',
    "[]",
    "{}",
    JSON.stringify({ ...valid, artifactId: 1 }),
    JSON.stringify({ ...valid, slugHash: undefined }),
    JSON.stringify({ ...valid, version: "3" }),
    JSON.stringify({ ...valid, version: 1.5 }),
    JSON.stringify({ ...valid, write: "yes" }),
    JSON.stringify({ ...valid, expires: "never" }),
  ])("is no grant: %s", (json) => {
    expect(verifyGrant(SECRET, forge("grant", json), NOW)).toBeNull();
  });

  test.each(["not json", "null", "{}", '{"expires":"never"}'])("is no session: %s", (json) => {
    expect(verifySession(SECRET, "pw", forge("session", json), NOW)).toBe(false);
  });
});

test("a session token is not accepted as a grant, and the reverse", () => {
  expect(verifyGrant(SECRET, signSession(SECRET, "pw", NOW), NOW)).toBeNull();
  expect(verifySession(SECRET, "pw", signGrant(SECRET, GRANT, NOW), NOW)).toBe(false);
  // Same payload, so only the signed prefix tells them apart.
  const json = JSON.stringify({ ...SIGNED, expires: Date.UTC(2027, 0, 1) / 1000 });
  expect(verifyGrant(SECRET, forge("grant", json), NOW)).not.toBeNull();
  expect(verifyGrant(SECRET, forge("session", json), NOW)).toBeNull();
});

test("changing the password invalidates sessions", () => {
  const token = signSession(SECRET, "hunter2", NOW);
  expect(verifySession(SECRET, "hunter3", token, NOW)).toBe(false);
  expect(verifySession("x".repeat(32), "hunter2", token, NOW)).toBe(false);
  for (const bad of garbage) expect(verifySession(SECRET, "hunter2", bad, NOW)).toBe(false);
});

test("a session token reveals nothing to guess the password with", () => {
  const payload = Buffer.from(signSession(SECRET, "hunter2", NOW).split(".")[0], "base64url").toString();
  expect(payload).not.toContain("hunter2");
  const other = signSession("x".repeat(32), "hunter2", NOW).split(".")[0];
  expect(Buffer.from(other, "base64url").toString()).not.toBe(payload);
});
