import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { buffer, text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { serve } from "@hono/node-server";
import { extract, pack } from "tar-stream";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { testDb } from "./helpers.ts";

const TOKEN = "t".repeat(32);
const BASE = "https://example.com/review";
const DAY = 86_400_000;
const auth = { authorization: `Bearer ${TOKEN}` };
const HTML = "<!doctype html><title>From the page</title><p>Grüße</p>";

async function setup(env: Record<string, string> = {}) {
  const config = loadConfig({
    PUBLIC_URL: BASE,
    PUBLISH_TOKEN: TOKEN,
    SECRET: "s".repeat(32),
    MAX_UPLOAD_MB: "1",
    ...env,
  });
  const db = await testDb();
  const artifacts = new Artifacts(db);
  const app = createApp({ config, artifacts });

  const call = async (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
    app.request(path, { method, body, headers: { ...auth, ...headers } });

  const send = (path: string, body: BodyInit = HTML, type = "text/html") =>
    call("POST", path, body, { "content-type": type });

  const create = async (query = "", body: BodyInit = HTML, type = "text/html") => {
    const res = await send(`/api/artifacts${query}`, body, type);
    expect(res.status).toBe(201);
    return (await res.json()) as { slug: string; url: string; version: number; warnings: string[] };
  };

  const list = async () => (await (await call("GET", "/api/artifacts")).json()) as Record<string, unknown>[];
  const titles = async () => (await list()).map((a) => a.title);
  const patch = (slug: string, body: unknown) =>
    call("PATCH", `/api/artifacts/${slug}`, typeof body === "string" ? body : JSON.stringify(body));

  return { app, db, artifacts, call, send, create, list, titles, patch };
}

async function folder(files: Record<string, string | Uint8Array>) {
  const tar = pack();
  for (const [name, content] of Object.entries(files)) tar.entry({ name }, Buffer.from(content));
  tar.finalize();
  return new Uint8Array(gzipSync(await buffer(tar)));
}

async function untar(body: ArrayBuffer) {
  const tar = extract();
  tar.end(gunzipSync(body));
  const files: Record<string, string> = {};
  for await (const entry of tar) files[entry.header.name] = (await buffer(entry)).toString();
  return files;
}

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

describe("authentication", () => {
  test("every /api route answers 401 without the token", async () => {
    const { app, create, list } = await setup();
    const { slug } = await create();
    const routes = [
      ["POST", "/api/artifacts"],
      ["GET", "/api/artifacts"],
      ["POST", `/api/artifacts/${slug}/versions?force=true`],
      ["GET", `/api/artifacts/${slug}/versions/latest`],
      ["PATCH", `/api/artifacts/${slug}`],
      ["POST", `/api/artifacts/${slug}/link`],
      ["DELETE", `/api/artifacts/${slug}`],
      ["GET", "/api/nothing"],
    ];
    const wrong = [undefined, "", "Bearer", "Bearer wrong", `Bearer ${TOKEN}x`, `Basic ${TOKEN}`, TOKEN];
    for (const [method, path] of routes) {
      for (const authorization of wrong) {
        const res = await app.request(path, {
          method,
          headers: authorization === undefined ? {} : { authorization },
        });
        expect(res.status, `${method} ${path} ${authorization}`).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
        expect(await errorOf(res)).toEqual(expect.any(String));
      }
    }
    expect(await list()).toMatchObject([{ slug, latest: 1 }]);
  });

  test("the scheme name is case-insensitive", async () => {
    const { app } = await setup();
    const res = await app.request("/api/artifacts", { headers: { authorization: `bEARER ${TOKEN}` } });
    expect(res.status).toBe(200);
  });
});

describe("publishing", () => {
  test("POST /api/artifacts?title=Checkout creates: 201 Published", async () => {
    const { create, titles } = await setup();
    const published = await create("?title=Checkout");
    expect(published).toEqual({
      slug: expect.stringMatching(/^[\w-]{22}$/),
      url: `${BASE}/a/${published.slug}`,
      version: 1,
      warnings: [],
    });
    expect(await titles()).toEqual(["Checkout"]);
  });

  test("warns about root-absolute paths", async () => {
    const { create } = await setup();
    const { warnings } = await create("", '<script src="/assets/app.js"></script>');
    expect(warnings).toEqual([expect.stringContaining("/assets/app.js")]);
  });

  test("trims the title and removes control characters", async () => {
    const { create, titles } = await setup();
    await create(`?title=${encodeURIComponent("  Check\u0000out\r\n ")}`);
    expect(await titles()).toEqual(["Checkout"]);
  });

  test("drops lone surrogates, which the database cannot store", async () => {
    const { create, patch, titles } = await setup();
    const { slug } = await create("", "<title>a&#xD800;b &#x1F600;</title>");
    expect(await titles()).toEqual(["ab 😀"]);
    expect((await patch(slug, '{"title":"c\\udc00d"}')).status).toBe(200);
    expect(await titles()).toEqual(["cd"]);
  });

  test("accepts 200 characters and rejects 201", async () => {
    const { send, titles } = await setup();
    expect((await send(`/api/artifacts?title=${"a".repeat(201)}`)).status).toBe(400);
    expect((await send(`/api/artifacts?title=${encodeURIComponent("😀".repeat(200))}`)).status).toBe(201);
    expect(await titles()).toEqual(["😀".repeat(200)]);
  });

  test("a missing title falls back to the HTML <title>, then 'Untitled'", async () => {
    const { create, titles } = await setup();
    const cases = [
      [HTML, "From the page"],
      ['<TITLE lang="en">\n  Two\n  lines </TITLE >', "Two lines"],
      ["<title>a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x41;&#66;</title>", `a & b <c> "d" 'e' AB`],
      ["<title>&amp;lt; &#99999999; &nbsp;</title>", "&lt; &#99999999; &nbsp;"],
      ["<title>1 < 2</title>", "1 < 2"],
      [`<title>${"x".repeat(300)}</title>`, "x".repeat(200)],
      ["<title>  </title>", "Untitled"],
      ["<p>no title</p>", "Untitled"],
      [`${" ".repeat(64 * 1024)}<title>Too late</title>`, "Untitled"],
    ];
    for (const [body, title] of cases) {
      const { slug } = await create("?title=", body);
      expect((await titles())[0], title).toBe(title);
      expect(slug).toBeTruthy();
      await sleep(2);
    }
  });

  test("POST versions?base=1 returns version 2", async () => {
    const { create, send } = await setup();
    const { slug, url } = await create();
    const res = await send(`/api/artifacts/${slug}/versions?base=1`, "<p>two</p>");
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ slug, url, version: 2, warnings: [] });
  });

  test("POST versions with an old base: 409 { error, latest: 2 }", async () => {
    const { create, send } = await setup();
    const { slug } = await create();
    await send(`/api/artifacts/${slug}/versions?base=1`);
    const res = await send(`/api/artifacts/${slug}/versions?base=1`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.any(String), latest: 2 });
  });

  test("POST versions without base and without force, or with a bad base: 400", async () => {
    const { create, send, list } = await setup();
    const { slug } = await create();
    const queries = ["", "?force=1", "?force=TRUE", "?base=0", "?base=-1", "?base=1.5", "?base=x&force=true"];
    for (const query of queries) {
      const res = await send(`/api/artifacts/${slug}/versions${query}`);
      expect(res.status, query).toBe(400);
      expect(await errorOf(res)).toMatch(/base/);
    }
    expect(await list()).toMatchObject([{ latest: 1 }]);
  });

  test("force=true publishes anyway", async () => {
    const { create, send } = await setup();
    const { slug } = await create();
    await send(`/api/artifacts/${slug}/versions?base=1`);
    const stale = await send(`/api/artifacts/${slug}/versions?base=1&force=true`);
    expect(await stale.json()).toMatchObject({ version: 3 });
    const without = await send(`/api/artifacts/${slug}/versions?force=true`);
    expect(await without.json()).toMatchObject({ version: 4 });
  });

  test("publishing to an unknown slug is 404", async () => {
    const { send } = await setup();
    expect((await send("/api/artifacts/nope/versions?base=1")).status).toBe(404);
  });

  test("UploadError status and message reach the client", async () => {
    const { send, call, list } = await setup();
    const cases: [BodyInit | undefined, string, number, RegExp][] = [
      ["x", "text/plain", 415, /text\/html/],
      [undefined, "text/html", 422, /empty/],
      ["x", "application/gzip", 422, /gzipped tar/],
      ["x".repeat(1024 * 1024 + 1), "text/html", 413, /limit of 1048576 bytes/],
    ];
    for (const [body, type, status, message] of cases) {
      const res = await call("POST", "/api/artifacts", body, { "content-type": type });
      expect(res.status, type).toBe(status);
      expect(await errorOf(res)).toMatch(message);
    }
    expect((await send("/api/artifacts")).status).toBe(201);
    expect(await list()).toHaveLength(1);
  });
});

describe("downloading", () => {
  test("GET versions/latest: single file as text/html, unmodified", async () => {
    const { create, call } = await setup();
    const { slug } = await create(`?title=${encodeURIComponent('Prüfung "A"/b\r\n')}`);
    const res = await call("GET", `/api/artifacts/${slug}/versions/latest`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Prufung-A-b-v1.html"');
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(HTML)));
    expect(res.headers.get("x-artifact-version")).toBe("1");
    expect(await res.text()).toBe(HTML);
  });

  test("GET versions/1 of a folder: application/gzip", async () => {
    const { create, send, call } = await setup();
    const files = { "index.html": "<p>one</p>", "assets/app.js": "1" };
    const { slug } = await create("?title=%E2%9C%93", await folder(files), "application/gzip");
    await send(`/api/artifacts/${slug}/versions?base=1`, "<p>two</p>");

    const res = await call("GET", `/api/artifacts/${slug}/versions/1`);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="artifact-v1.tar.gz"');
    expect(res.headers.get("x-artifact-version")).toBe("1");
    expect(await untar(await res.arrayBuffer())).toEqual(files);

    const latest = await call("GET", `/api/artifacts/${slug}/versions/latest`);
    expect(latest.headers.get("x-artifact-version")).toBe("2");
    expect(await latest.text()).toBe("<p>two</p>");
  });

  test("a folder holding only one other file next to index.html stays a tar", async () => {
    const { create, call } = await setup();
    const { slug } = await create("", await folder({ "index.html": "a", "b.css": "b" }), "application/gzip");
    const res = await call("GET", `/api/artifacts/${slug}/versions/latest`);
    expect(res.headers.get("content-type")).toBe("application/gzip");
  });

  test("anything but latest or an existing version is 404", async () => {
    const { create, call } = await setup();
    const { slug } = await create();
    for (const n of ["0", "2", "01", "1.0", "-1", "abc", "9".repeat(30)]) {
      const res = await call("GET", `/api/artifacts/${slug}/versions/${n}`);
      expect(res.status, n).toBe(404);
      expect(await errorOf(res)).toBe("Not found");
    }
    expect((await call("GET", "/api/artifacts/nope/versions/latest")).status).toBe(404);
  });
});

describe("managing", () => {
  test("GET /api/artifacts lists with url, openComments, expiresAt", async () => {
    const { create, list, db } = await setup({ EXPIRE_AFTER_DAYS: "30" });
    const { slug } = await create("?title=Checkout");
    const { id, createdAt, lastActivityAt } = await db.artifact.findUniqueOrThrow({ where: { slug } });
    for (const status of ["open", "in_progress", "resolved"]) {
      await db.sitepingFeedback.create({
        data: {
          projectName: id,
          status,
          type: "bug",
          message: "m",
          url: "u",
          viewport: "v",
          userAgent: "a",
          authorName: "n",
          authorEmail: "e",
          clientId: status,
        },
      });
    }
    expect(await list()).toEqual([
      {
        slug,
        url: `${BASE}/a/${slug}`,
        title: "Checkout",
        latest: 1,
        openComments: 2,
        createdAt: createdAt.toISOString(),
        expiresAt: new Date(lastActivityAt.getTime() + 30 * DAY).toISOString(),
      },
    ]);
  });

  test("PATCH sets title and expireAfterDays; 0 means never; null inherits", async () => {
    const { create, patch, db } = await setup({ EXPIRE_AFTER_DAYS: "30" });
    const { slug } = await create();
    const { lastActivityAt } = await db.artifact.findUniqueOrThrow({ where: { slug } });
    const expiry = (days: number) => new Date(lastActivityAt.getTime() + days * DAY).toISOString();

    const res = await patch(slug, { title: " New\n ", expireAfterDays: 7 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ slug, title: "New", expiresAt: expiry(7) });
    expect(await (await patch(slug, { expireAfterDays: 0 })).json()).toMatchObject({ expiresAt: null });
    expect(await (await patch(slug, { expireAfterDays: null })).json()).toMatchObject({
      title: "New",
      expiresAt: expiry(30),
    });
    expect((await patch(slug, { expireAfterDays: 3650 })).status).toBe(200);
  });

  test("without a deployment default nothing expires", async () => {
    const { create, list } = await setup();
    await create();
    expect(await list()).toMatchObject([{ expiresAt: null }]);
  });

  test("PATCH rejects anything else with 400", async () => {
    const { create, patch, list } = await setup();
    const { slug } = await create();
    const bodies = [
      "",
      "{",
      "null",
      "[]",
      "1",
      {},
      { slug: "x" },
      { title: "ok", other: 1 },
      { title: 1 },
      { title: null },
      { title: " \n " },
      { title: "a".repeat(201) },
      { expireAfterDays: -1 },
      { expireAfterDays: 3651 },
      { expireAfterDays: 1.5 },
      { expireAfterDays: "7" },
      { title: "ok", expireAfterDays: "7" },
    ];
    for (const body of bodies) {
      const res = await patch(slug, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorOf(res)).toMatch(/expireAfterDays/);
    }
    expect(await list()).toMatchObject([{ title: "From the page" }]);
  });

  test("PATCH limits the body to 64 KB", async () => {
    const { create, patch } = await setup();
    const { slug } = await create();
    const res = await patch(slug, `{"title":"a"}${" ".repeat(64 * 1024)}`);
    expect(res.status).toBe(413);
    expect(await errorOf(res)).toMatch(/64 KB/);
    expect((await patch("nope", { title: "a" })).status).toBe(404);
  });

  test("POST link returns a new url; the old slug is 404", async () => {
    const { create, call } = await setup();
    const { slug } = await create();
    const res = await call("POST", `/api/artifacts/${slug}/link`);
    expect(res.status).toBe(200);
    const next = (await res.json()) as { slug: string; url: string };
    expect(next).toEqual({ slug: expect.not.stringContaining(slug), url: `${BASE}/a/${next.slug}` });
    expect((await call("GET", `/api/artifacts/${slug}/versions/latest`)).status).toBe(404);
    expect((await call("POST", `/api/artifacts/${slug}/link`)).status).toBe(404);
    expect((await call("GET", `/api/artifacts/${next.slug}/versions/latest`)).status).toBe(200);
  });

  test("DELETE: 204, then 404", async () => {
    const { create, call, list } = await setup();
    const { slug } = await create();
    expect((await call("DELETE", `/api/artifacts/${slug}`)).status).toBe(204);
    expect((await call("DELETE", `/api/artifacts/${slug}`)).status).toBe(404);
    expect(await list()).toEqual([]);
  });
});

describe("errors", () => {
  test("unknown /api routes are a JSON 404", async () => {
    const { call } = await setup();
    for (const path of ["/api", "/api/nothing", "/api/artifacts/x/nothing"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }
  });

  test("an unexpected failure is a generic 500, with the details in the log", async () => {
    const { artifacts, call } = await setup();
    const failure = new Error("database is on fire");
    vi.spyOn(artifacts, "list").mockRejectedValue(failure);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const res = await call("GET", "/api/artifacts");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(log).toHaveBeenCalledWith(failure);
  });
});

describe("over a real connection", () => {
  async function listen(env?: Record<string, string>) {
    const context = await setup(env);
    const server = serve({ fetch: context.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
    await once(server, "listening");
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: BodyInit, type = "text/html") =>
      fetch(`${origin}/api/artifacts`, {
        method: "POST",
        body,
        headers: { ...auth, "content-type": type },
        signal: AbortSignal.timeout(10_000),
      });
    // Sends the headers and part of the body, and leaves the rest to the test.
    const partial = (part: string, length: number, headers: Record<string, string> = auth) => {
      const req = request(`${origin}/api/artifacts`, {
        method: "POST",
        headers: { ...headers, "content-type": "text/html", "content-length": length },
      });
      req.on("error", () => {});
      req.write(part);
      const status = new Promise<number>((resolve) => {
        req.on("response", (res) => resolve(res.resume().statusCode as number));
      });
      return { req, status };
    };
    // Like Python's http.client: reads nothing until the whole body is written.
    const sendAllThenRead = (body: Buffer | string, type: string, path = "/api/artifacts") =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
        socket.on("error", reject);
        socket.write(
          `POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n` +
            `Content-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`,
        );
        socket.write(body, async (error) => {
          if (error) return reject(error);
          const answer = await text(socket);
          resolve({
            status: Number(answer.split(" ")[1]),
            body: answer.slice(answer.indexOf("\r\n\r\n")),
          });
        });
      });
    return { ...context, origin, post, partial, sendAllThenRead };
  }

  const huge = 100 * 1024 * 1024;
  const oversized: [string, string, () => Promise<Buffer<ArrayBuffer>>][] = [
    ["text/html", "one file", async () => Buffer.alloc(huge, "x")],
    [
      "application/gzip",
      "a folder",
      async () => Buffer.from(await folder({ "index.html": randomBytes(huge) })),
    ],
  ];

  test.each(oversized)("the client receives 413 for %s far over the limit", async (type, _name, body) => {
    const { post, sendAllThenRead, list } = await listen();
    const big = await body();
    const res = await post(big, type);
    expect(res.status).toBe(413);
    expect(await errorOf(res)).toMatch(/limit/);
    expect(await sendAllThenRead(big, type)).toMatchObject({
      status: 413,
      body: expect.stringContaining("limit"),
    });
    expect((await post(HTML)).status).toBe(201);
    expect(await list()).toHaveLength(1);
  });

  test("other refused uploads are answered after the whole body too", async () => {
    const { sendAllThenRead, post } = await listen();
    const big = "x".repeat(huge);
    expect(await sendAllThenRead(big, "text/plain")).toMatchObject({ status: 415 });
    expect(await sendAllThenRead(big, "text/html", "/api/artifacts/x/versions")).toMatchObject({
      status: 400,
    });
    expect((await post(HTML)).status).toBe(201);
  });

  test("a stalled refused upload holds up no other upload, and no other answer once gone", async () => {
    const { partial, post, sendAllThenRead } = await listen();
    const stalled = partial("x".repeat(2 * 1024 * 1024), 10 * 1024 * 1024);
    await sleep(100);
    expect((await post(HTML)).status).toBe(201);

    let answered = false;
    const next = sendAllThenRead("x".repeat(huge), "text/plain").finally(() => {
      answered = true;
    });
    await sleep(100);
    expect(answered).toBe(false);
    stalled.req.destroy();
    expect(await next).toMatchObject({ status: 415 });
  });

  test("rejects a missing token without waiting for the body", async () => {
    const { partial } = await listen();
    const { status } = partial("<p>", 1000, {});
    expect(await status).toBe(401);
  });

  test("a client that disconnects while sending releases the next upload", async () => {
    const { partial, post, titles } = await listen();
    const log = vi.spyOn(console, "error");
    onTestFinished(() => log.mockRestore());
    const stuck = partial("<title>Stuck</title>", 1000);
    await sleep(100);
    let done = false;
    const next = post(HTML).finally(() => {
      done = true;
    });
    await sleep(100);
    expect(done).toBe(false);

    stuck.req.destroy();
    expect((await next).status).toBe(201);
    expect(await titles()).toEqual(["From the page"]);
    expect(log).not.toHaveBeenCalled();
  });

  test.each([
    ["half sent", 1000],
    ["fully sent", 20],
  ])("a client that disconnects while waiting, body %s, holds up nothing", async (_, length) => {
    const { partial, post, titles } = await listen();
    const log = vi.spyOn(console, "error");
    onTestFinished(() => log.mockRestore());
    const first = partial("<title>First</title>", 24);
    await sleep(100);
    const gone = partial("<title>Gone!</title>", length);
    await sleep(100);
    gone.req.destroy();
    await sleep(100);
    const last = post("<title>Last</title>");

    first.req.end("<p>!");
    expect(await first.status).toBe(201);
    expect((await last).status).toBe(201);
    expect(await titles()).toEqual(["Last", "First"]);
    expect(log).not.toHaveBeenCalled();
  });
});
