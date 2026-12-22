import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { etag } from "hono/etag";
import type { AppDeps } from "./app.ts";

const FILES = {
  "review.js": "text/javascript; charset=utf-8",
  "review.css": "text/css; charset=utf-8",
  "widget.js": "text/javascript; charset=utf-8",
  "widget.js.LEGAL.txt": "text/plain; charset=utf-8",
};

export function publicRoutes({ config }: Pick<AppDeps, "config">): Hono {
  const files = new Hono();

  const serve = (path: string, data: Buffer, headers: Record<string, string>) => {
    const body = new Uint8Array(data);
    const tag = `"${createHash("sha256").update(body).digest("hex")}"`;
    const all = { ...headers, "X-Content-Type-Options": "nosniff", ETag: tag };
    files.get(path, etag(), (c) => c.body(body, 200, all));
  };

  for (const [name, type] of Object.entries(FILES)) {
    // The same path from src/ and from the bundle in dist/.
    const body = readFileSync(new URL(`../dist/public/${name}`, import.meta.url));
    serve(`/${name}`, body, { "Content-Type": type, "Cache-Control": "no-cache" });
  }

  const [, type, data] = /^data:([^;]+);base64,(.+)$/.exec(config.brand.logo ?? "") ?? [];
  if (data) {
    serve("/brand/logo", Buffer.from(data, "base64"), {
      "Content-Type": type,
      "Cache-Control": "public, max-age=3600",
      // An SVG opened directly is a document of this site and could run scripts.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    });
  }
  return files;
}
