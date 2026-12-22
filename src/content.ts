import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { type Context, Hono } from "hono";
import type { AppDeps } from "./app.ts";
import type { Artifacts, FileInfo } from "./artifacts.ts";
import { verifyGrant } from "./tokens.ts";

// Never allow-same-origin: artifacts run arbitrary scripts.
export const SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-downloads";

const ENTITIES: Record<string, string> = { "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" };

// Absolute, because a <base href> in the artifact would move a relative one to another host.
export const widgetTag = (publicUrl: string) =>
  `<script src="${publicUrl.replace(/[&"<>]/g, (c) => ENTITIES[c])}/widget.js" defer></script>`;

const HEADERS = {
  "Content-Security-Policy": `sandbox ${SANDBOX}`,
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};
const FORBIDDEN = "This link is not valid or has expired. Reload the review page.";
const RANGE = /^bytes=(\d*)-(\d*)$/;

// undefined: send the whole file. null: the file has no byte in the range.
function singleRange(header: string, size: number): [number, number] | null | undefined {
  const [, first, last] = RANGE.exec(header) ?? [];
  if (!first && !last) return;
  if (first && last && Number(last) < Number(first)) return;
  const start = first ? Number(first) : Math.max(size - Number(last), 0);
  if (start >= size) return null;
  return [start, first && last ? Math.min(Number(last), size - 1) : size - 1];
}

export const matches = (ifNoneMatch: string, etag: string) =>
  ifNoneMatch.split(",").some((tag) => [etag, "*"].includes(tag.trim().replace(/^W\//, "")));

function stream(artifacts: Artifacts, file: FileInfo, start: number, end: number, tail: string) {
  async function* chunks() {
    yield* artifacts.read(file, start, end);
    if (tail) yield Buffer.from(tail);
  }
  const source = Readable.from(chunks(), { objectMode: false });
  return Readable.toWeb(source) as ReadableStream<Uint8Array<ArrayBuffer>>;
}

export function contentRoutes({ config, artifacts }: AppDeps): Hono {
  const content = new Hono();
  const notFound = (c: Context) => c.text("404 Not Found", 404);
  const widget = widgetTag(config.publicUrl);
  const widgetHash = createHash("sha256").update(widget).digest("hex").slice(0, 8);

  // After next(), so that error responses get the headers too.
  content.use("/c/*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(HEADERS)) c.res.headers.set(name, value);
  });

  content.all("/c/*", async (c) => {
    const { method } = c.req;
    if (method !== "GET" && method !== "HEAD") {
      return c.text("405 Method Not Allowed", 405, { Allow: "GET, HEAD" });
    }
    // c.req.path is already partly decoded, so the raw path is split here and decoded once.
    const url = new URL(c.req.url);
    const [, , token = "", ...segments] = url.pathname.split("/");
    const grant = verifyGrant(config.secret, token);
    if (!grant || !(await artifacts.isCurrent(grant.artifactId, grant.slug))) return c.text(FORBIDDEN, 403);
    // "./" keeps a folder name with a colon from reading as a URL scheme.
    const toFolder = (name: string) => c.redirect(`./${name}/${url.search}`);
    if (segments.length === 0) return toFolder(token);

    let path: string;
    try {
      path = decodeURIComponent(segments.join("/")).normalize("NFC");
    } catch {
      return notFound(c);
    }
    if (path === "" || path.endsWith("/")) path += "index.html";

    const file = await artifacts.file(grant.artifactId, grant.version, path);
    if (!file) {
      const folder = await artifacts.file(grant.artifactId, grant.version, `${path}/index.html`);
      return folder ? toFolder(segments[segments.length - 1]) : notFound(c);
    }

    const html = file.contentType.startsWith("text/html");
    const tail = html ? widget : "";
    const etag = `"${file.hash}${html ? `-${widgetHash}` : ""}"`;
    const headers: Record<string, string> = {
      ETag: etag,
      "Cache-Control": html ? "no-cache" : "private, max-age=86400",
    };
    if (!html) headers["Accept-Ranges"] = "bytes";
    if (matches(c.req.header("if-none-match") ?? "", etag)) return c.body(null, 304, headers);

    const ifRange = c.req.header("if-range");
    const useRange = !html && (!ifRange || ifRange === etag);
    const range = useRange ? singleRange(c.req.header("range") ?? "", file.size) : undefined;
    if (range === null) {
      return c.text("416 Range Not Satisfiable", 416, { "Content-Range": `bytes */${file.size}` });
    }
    const [start, end] = range ?? [0, file.size - 1];
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;
    headers["Content-Type"] = file.contentType;
    headers["Content-Length"] = String(end - start + 1 + Buffer.byteLength(tail));

    const status = range ? 206 : 200;
    // A HEAD must not open the stream: hono drops the body without cancelling it.
    if (method === "HEAD") return c.body(null, status, headers);
    return c.body(stream(artifacts, file, start, end, tail), status, headers);
  });

  return content;
}
