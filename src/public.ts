import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { etag } from "hono/etag";

const FILES = {
  "review.js": "text/javascript; charset=utf-8",
  "review.css": "text/css; charset=utf-8",
};

export function publicRoutes(): Hono {
  const files = new Hono();
  for (const [name, type] of Object.entries(FILES)) {
    // The same path from src/ and from the bundle in dist/.
    const body = readFileSync(new URL(`../dist/public/${name}`, import.meta.url));
    const headers = {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ETag: `"${createHash("sha256").update(body).digest("hex")}"`,
    };
    files.get(`/${name}`, etag(), (c) => c.body(body, 200, headers));
  }
  return files;
}
