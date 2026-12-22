import { once } from "node:events";
import { get, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { expect, onTestFinished, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts, CHUNK_BYTES, type StoredFile } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { SANDBOX, WIDGET_TAG } from "../src/content.ts";
import { signGrant } from "../src/tokens.ts";
import { testDb } from "./helpers.ts";

const SECRET = "s".repeat(32);
const PAGE = "<!doctype html><title>T</title><p>Grüße</p>";
const VIDEO = Uint8Array.from({ length: CHUNK_BYTES * 2 + 1000 }, (_, i) => (i * 7) % 251);

const file = (path: string, contentType: string, data: string | Uint8Array): StoredFile => ({
  path,
  contentType,
  data: Buffer.from(data),
});
const html = (path: string, data: string) => file(path, "text/html; charset=utf-8", data);

const FILES = [
  html("index.html", PAGE),
  html("sub/index.html", "<p>sub</p>"),
  html("sub/deep/index.html", "<p>deep</p>"),
  html("odd:name/index.html", "<p>odd</p>"),
  file("data.json", "application/json; charset=utf-8", '{"a":1}'),
  file("empty.txt", "text/plain; charset=utf-8", ""),
  file("video.mp4", "video/mp4", VIDEO),
  file("Über uns/bild 1.png", "image/png", "png-bytes"),
  file("100%.txt", "text/plain; charset=utf-8", "percent"),
];

async function setup(files: StoredFile[] = FILES) {
  const config = loadConfig({
    PUBLIC_URL: "https://example.com",
    PUBLISH_TOKEN: "t".repeat(32),
    SECRET,
  });
  const artifacts = new Artifacts(await testDb());
  const app = createApp({ config, artifacts });

  const publish = async (contents: StoredFile[]) => {
    const { id, slug } = await artifacts.create("T", contents);
    const grant = signGrant(SECRET, { artifactId: id, slug, version: 1, write: false });
    return { id, slug, base: `/c/${grant}` };
  };
  const artifact = await publish(files);
  const call = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    app.request(`${artifact.base}/${path}`, { method, headers });

  return { app, artifacts, publish, call, ...artifact };
}

const bytes = async (res: Response) => Buffer.from(await res.arrayBuffer());

function expectSecurityHeaders(res: Response) {
  expect(Object.fromEntries(res.headers)).toMatchObject({
    "content-security-policy": `sandbox ${SANDBOX}`,
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex",
  });
}

test("the sandbox never allows the same origin", () => {
  expect(SANDBOX).toBe("allow-scripts allow-forms allow-modals allow-popups allow-downloads");
  expect(WIDGET_TAG).toBe('<script src="/widget.js" defer></script>');
});

test("serves index.html for / and for sub/", async () => {
  const { call } = await setup();
  expect(await (await call("")).text()).toBe(PAGE + WIDGET_TAG);
  expect(await (await call("index.html")).text()).toBe(PAGE + WIDGET_TAG);
  expect(await (await call("sub/")).text()).toBe(`<p>sub</p>${WIDGET_TAG}`);
  expect(await (await call("sub/deep/")).text()).toBe(`<p>deep</p>${WIDGET_TAG}`);
});

test.each([
  ["sub", "./sub/"],
  ["sub/deep", "./deep/"],
  ["sub?tab=2", "./sub/?tab=2"],
  ["odd:name", "./odd:name/"],
])("redirects the folder %s to a relative %s", async (path, location) => {
  const { call, base } = await setup();
  const res = await call(path);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(location);
  expectSecurityHeaders(res);
  const target = new URL(location, `https://example.com${base}/${path}`);
  expect(target.pathname).toBe(`${base}/${path.split("?")[0]}/`);
});

test("redirects a grant without a trailing slash", async () => {
  const { app, base } = await setup();
  const res = await app.request(base);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(`./${base.slice("/c/".length)}/`);
  expectSecurityHeaders(res);
});

test("HTML ends with WIDGET_TAG and is otherwise unchanged", async () => {
  const { call } = await setup();
  const res = await call("");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(PAGE + WIDGET_TAG)));
  expect(res.headers.get("accept-ranges")).toBeNull();
  expect(await bytes(res)).toEqual(Buffer.from(PAGE + WIDGET_TAG));
});

test("HTML ignores Range and is sent whole", async () => {
  const { call } = await setup();
  const res = await call("", { range: "bytes=0-3" });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-range")).toBeNull();
  expect(await res.text()).toBe(PAGE + WIDGET_TAG);
});

test("non-HTML files are byte-identical", async () => {
  const { call } = await setup();
  const res = await call("video.mp4");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("video/mp4");
  expect(res.headers.get("content-length")).toBe(String(VIDEO.length));
  expect(res.headers.get("accept-ranges")).toBe("bytes");
  expect((await bytes(res)).equals(VIDEO)).toBe(true);
  expect(await (await call("data.json")).text()).toBe('{"a":1}');
  const empty = await call("empty.txt");
  expect(empty.status).toBe(200);
  expect(await empty.text()).toBe("");
});

test("every response, including 404, has the sandbox CSP, ACAO *, nosniff, no-referrer and noindex", async () => {
  const { app, call, base, artifacts } = await setup();
  const responses = [
    await call(""),
    await call("data.json"),
    await call("video.mp4", { range: "bytes=0-1" }),
    await call("video.mp4", { range: `bytes=${VIDEO.length}-` }),
    await call("sub"),
    await call("nope"),
    await call("%zz"),
    await call("%00"),
    await call("a%0Ab"),
    await call("a%E2%80%A8b"),
    await call("", {}, "HEAD"),
    await call("", {}, "POST"),
    await call("", {}, "OPTIONS"),
    await app.request(base),
    await app.request("/c"),
    await app.request("/c/"),
    await app.request("/c/bad/index.html"),
    await app.request("/c/bad%0A/index.html"),
  ];
  const etag = responses[0].headers.get("etag") ?? "";
  responses.push(await call("", { "if-none-match": etag }));
  vi.spyOn(artifacts, "file").mockRejectedValue(new Error("database gone"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  responses.push(await call(""));
  expect(responses.map((res) => res.status)).toEqual([
    200, 200, 206, 416, 302, 404, 404, 404, 404, 404, 200, 405, 405, 302, 403, 403, 403, 403, 304, 500,
  ]);
  for (const res of responses) expectSecurityHeaders(res);
});

test("serves 'Über uns/bild 1.png' from its encoded URL", async () => {
  const { call } = await setup();
  // The second spelling is decomposed, as macOS writes it.
  for (const folder of ["%C3%9Cber%20uns", "U%CC%88ber%20uns"]) {
    const res = await call(`${folder}/bild%201.png`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("png-bytes");
  }
  expect((await call("%C3%9Cber%20uns%2Fbild%201.png")).status).toBe(200);
});

test("decodes the path once", async () => {
  const { call } = await setup();
  expect(await (await call("100%25.txt")).text()).toBe("percent");
  expect((await call("100%2525.txt")).status).toBe(404);
  expect((await call("100%.txt")).status).toBe(404);
});

test("bad grant: 403; unknown path: 404", async () => {
  const { app, call, id, slug } = await setup();
  const expired = signGrant(SECRET, { artifactId: id, slug, version: 1, write: false }, new Date(0));
  const foreign = signGrant("x".repeat(32), { artifactId: id, slug, version: 1, write: false });
  for (const grant of [expired, foreign, "bad", "a.b"]) {
    const res = await app.request(`/c/${grant}/index.html`);
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toMatch(/expired.*[Rr]eload the review page/);
  }
  for (const path of ["nope", "nope/", "sub//", "data.json/", "%E2%82"]) {
    const res = await call(path);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe("404 Not Found");
  }
});

test("a grant for a replaced slug: 403", async () => {
  const { artifacts, call, slug } = await setup();
  await artifacts.replaceSlug(slug);
  expect((await call("")).status).toBe(403);
  expect((await call("data.json", { "if-none-match": "*" })).status).toBe(403);
});

test("a grant for artifact A never serves artifact B's file", async () => {
  const { app, publish, call } = await setup();
  const other = await publish([html("index.html", "<p>B</p>"), html("only-b.html", "<p>secret</p>")]);
  expect((await call("only-b.html")).status).toBe(404);
  expect(await (await call("")).text()).toBe(PAGE + WIDGET_TAG);
  expect((await app.request(`${other.base}/data.json`)).status).toBe(404);
  expect(await (await app.request(`${other.base}/only-b.html`)).text()).toBe(`<p>secret</p>${WIDGET_TAG}`);
});

test("a grant serves only its own version", async () => {
  const { artifacts, call, slug } = await setup();
  await artifacts.publish(slug, [html("index.html", "<p>v2</p>")], { base: 1, force: false });
  expect(await (await call("")).text()).toBe(PAGE + WIDGET_TAG);
});

test("checking a grant costs one lookup", async () => {
  const { artifacts, call } = await setup();
  const isCurrent = vi.spyOn(artifacts, "isCurrent");
  await (await call("data.json")).arrayBuffer();
  expect(isCurrent).toHaveBeenCalledTimes(1);
});

test("Range: bytes=0-99 returns 206 with 100 bytes", async () => {
  const { call } = await setup();
  const res = await call("video.mp4", { range: "bytes=0-99" });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe(`bytes 0-99/${VIDEO.length}`);
  expect(res.headers.get("content-length")).toBe("100");
  expect(res.headers.get("accept-ranges")).toBe("bytes");
  expect(await bytes(res)).toEqual(Buffer.from(VIDEO.subarray(0, 100)));
});

test.each([
  [`bytes=${CHUNK_BYTES - 10}-${CHUNK_BYTES + 9}`, CHUNK_BYTES - 10, CHUNK_BYTES + 9],
  [`bytes=${CHUNK_BYTES * 2}-`, CHUNK_BYTES * 2, VIDEO.length - 1],
  ["bytes=-100", VIDEO.length - 100, VIDEO.length - 1],
  ["bytes=-99999999", 0, VIDEO.length - 1],
  ["bytes=10-99999999999999999999", 10, VIDEO.length - 1],
])("Range: %s", async (range, start, end) => {
  const { call } = await setup();
  const res = await call("video.mp4", { range });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/${VIDEO.length}`);
  expect(res.headers.get("content-length")).toBe(String(end - start + 1));
  expect((await bytes(res)).equals(VIDEO.subarray(start, end + 1))).toBe(true);
});

test.each([
  ["video.mp4", `bytes=${VIDEO.length}-`, VIDEO.length],
  ["video.mp4", "bytes=99999999999999999999-", VIDEO.length],
  ["video.mp4", "bytes=-0", VIDEO.length],
  ["empty.txt", "bytes=0-", 0],
  ["empty.txt", "bytes=-5", 0],
])("%s with Range %s is 416", async (path, range, size) => {
  const { call } = await setup();
  const res = await call(path, { range });
  expect(res.status).toBe(416);
  expect(res.headers.get("content-range")).toBe(`bytes */${size}`);
});

test.each(["bytes=0-1,3-4", "bytes=5-4", "bytes=-", "bytes=a-b", "items=0-1", "bytes 0-1"])(
  "ignores Range: %s",
  async (range) => {
    const { call } = await setup();
    const res = await call("data.json", { range });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"a":1}');
  },
);

test("If-Range keeps the range only for a matching ETag", async () => {
  const { call } = await setup();
  const etag = (await call("data.json")).headers.get("etag") ?? "";
  const range = "bytes=0-0";
  expect((await call("data.json", { range, "if-range": etag })).status).toBe(206);
  for (const stale of ['"other"', `W/${etag}`, "Tue, 22 Dec 2026 10:00:00 GMT"]) {
    const res = await call("data.json", { range, "if-range": stale });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"a":1}');
  }
});

test("HTML is no-cache, other files private, max-age=86400", async () => {
  const { call } = await setup();
  expect((await call("")).headers.get("cache-control")).toBe("no-cache");
  expect((await call("data.json")).headers.get("cache-control")).toBe("private, max-age=86400");
});

test("If-None-Match gives 304 for the content hash, with a suffix for HTML", async () => {
  const same = "same bytes";
  const { call } = await setup([html("index.html", same), file("a.txt", "text/plain; charset=utf-8", same)]);
  const page = (await call("")).headers.get("etag") ?? "";
  const plain = (await call("a.txt")).headers.get("etag") ?? "";
  expect(plain).toMatch(/^"[\da-f]{64}"$/);
  expect(page).toBe(`${plain.slice(0, -1)}-w"`);

  for (const match of [page, `W/${page}`, `"x", ${page}`, "*"]) {
    const res = await call("", { "if-none-match": match });
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(page);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toBe("");
    expectSecurityHeaders(res);
  }
  expect((await call("", { "if-none-match": plain })).status).toBe(200);
});

async function listen(app: Awaited<ReturnType<typeof setup>>["app"]) {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  await once(server, "listening");
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("HEAD has the headers of GET, no body, and reads no content", async () => {
  const { app, artifacts, base } = await setup();
  const origin = await listen(app);
  const read = vi.spyOn(artifacts, "read");

  for (const [path, headers, status, length] of [
    ["", {}, 200, Buffer.byteLength(PAGE + WIDGET_TAG)],
    ["video.mp4", {}, 200, VIDEO.length],
    ["video.mp4", { range: "bytes=0-9" }, 206, 10],
  ] as const) {
    const req = request(`${origin}${base}/${path}`, { method: "HEAD", headers }).end();
    const [res] = await once(req, "response");
    expect(res.statusCode).toBe(status);
    expect(res.headers["content-length"]).toBe(String(length));
    expect(res.headers["content-security-policy"]).toBe(`sandbox ${SANDBOX}`);
    expect(await buffer(res)).toHaveLength(0);
  }
  expect(read).not.toHaveBeenCalled();
});

test("sends a large file over a socket with the headers", async () => {
  const { app, base } = await setup();
  const origin = await listen(app);
  const [res] = await once(get(`${origin}${base}/video.mp4`), "response");
  expect(res.headers["content-length"]).toBe(String(VIDEO.length));
  expect(res.headers["content-security-policy"]).toBe(`sandbox ${SANDBOX}`);
  expect((await buffer(res)).equals(VIDEO)).toBe(true);
});

test("stops reading when the client disconnects", async () => {
  const large = new Uint8Array(CHUNK_BYTES * 200);
  const { app, artifacts, base } = await setup([file("large.bin", "application/octet-stream", large)]);
  const origin = await listen(app);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  onTestFinished(() => {
    log.mockRestore();
    info.mockRestore();
  });

  const read = artifacts.read.bind(artifacts);
  let chunks = 0;
  let closed = false;
  vi.spyOn(artifacts, "read").mockImplementation(async function* (...args) {
    try {
      for await (const chunk of read(...args)) {
        chunks++;
        yield chunk;
      }
    } finally {
      closed = true;
    }
  });

  const [res] = await once(get(`${origin}${base}/large.bin`), "response");
  await once(res, "data");
  res.destroy();
  await vi.waitFor(() => expect(closed).toBe(true));
  const reached = chunks;
  await sleep(50);
  expect(chunks).toBe(reached);
  expect(chunks).toBeLessThan(200);
  expect(log).not.toHaveBeenCalled();
  expect(info).not.toHaveBeenCalled();
});
