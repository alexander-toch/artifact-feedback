import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { accepts } from "hono/accepts";
import { etag } from "hono/etag";
import type { AppDeps } from "./app.ts";

const FILES: Record<string, string> = {
  "review.js": "text/javascript; charset=utf-8",
  "review.css": "text/css; charset=utf-8",
  "widget.js": "text/javascript; charset=utf-8",
};
// Both stand for this deployment in skill/SKILL.md.
const EXAMPLE_URL = "https://artifacts.example.com";
const ASK_FOR_PASSWORD = "Ask the developer whether a review password is set.";
const LICENSES = "widget.js.LEGAL.txt";

const withTag = (data: Buffer, headers: Record<string, string>) => {
  const body = new Uint8Array(data);
  const tag = `"${createHash("sha256").update(body).digest("hex")}"`;
  return { body, headers: { ...headers, "X-Content-Type-Options": "nosniff", ETag: tag } };
};

export function publicRoutes({ config }: Pick<AppDeps, "config">): Hono {
  const files = new Hono();

  const serve = (path: string, data: Buffer, headers: Record<string, string>) => {
    const file = withTag(data, headers);
    files.get(path, etag(), (c) => c.body(file.body, 200, file.headers));
  };
  // The same path from src/ and from the bundle in dist/.
  const read = (name: string) => readFileSync(new URL(`../dist/public/${name}`, import.meta.url));

  for (const [name, type] of Object.entries(FILES)) {
    const data = read(name);
    const headers = { "Content-Type": type, "Cache-Control": "no-cache", Vary: "Accept-Encoding" };
    const plain = withTag(data, headers);
    const zipped = withTag(gzipSync(data, { level: 9 }), { ...headers, "Content-Encoding": "gzip" });
    files.get(`/${name}`, etag(), (c) => {
      const supports = ["gzip", "identity"];
      const encoding = accepts(c, { header: "Accept-Encoding", supports, default: "identity" });
      const file = encoding === "gzip" ? zipped : plain;
      return c.body(file.body, 200, file.headers);
    });
  }
  serve(`/${LICENSES}`, read(LICENSES), {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
  });

  const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8")
    .replaceAll(EXAMPLE_URL, () => config.publicUrl)
    .replace(
      ASK_FOR_PASSWORD,
      config.reviewPassword
        ? "This deployment also asks for a review password, which the developer has."
        : "This deployment has no review password.",
    );
  serve("/skill.md", Buffer.from(skill), {
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "no-cache",
  });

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
