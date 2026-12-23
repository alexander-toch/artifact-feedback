import { gunzipSync, gzipSync } from "node:zlib";
import { PrismaStore } from "@siteping/adapter-prisma";
import { expect, onTestFinished, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { SANDBOX } from "../src/content.ts";
import { Limiter } from "../src/limiter.ts";
import { accentColors, contrast } from "../src/review-page.ts";
import { signSession, slugHash, verifyGrant } from "../src/tokens.ts";
import { testDb } from "./helpers.ts";

const SECRET = "s".repeat(32);
const PASSWORD = "open sesame";
const LOGO = "data:image/png;base64,AAAA";

async function setup(env: NodeJS.ProcessEnv = {}, title = "Quarterly report", versions = 2) {
  const config = loadConfig({
    PUBLIC_URL: "https://example.com",
    PUBLISH_TOKEN: "t".repeat(32),
    SECRET,
    ...env,
  });
  const db = await testDb();
  const artifacts = new Artifacts(db);
  const app = createApp({ config, db, artifacts, comments: new PrismaStore(db) });
  const files = [{ path: "index.html", contentType: "text/html", data: Buffer.from("<p>x</p>") }];
  const { id, slug } = await artifacts.create(title, files);
  for (let base = 1; base < versions; base++) await artifacts.publish(slug, files, { base, force: false });

  const url = `/a/${slug}`;
  const get = (path = "", headers: Record<string, string> = {}) => app.request(url + path, { headers });
  const unlock = (password: string, fields: Record<string, string> = {}) =>
    app.request(`${url}/unlock`, { method: "POST", body: new URLSearchParams({ password, ...fields }) });
  return { app, artifacts, files, id, slug, url, get, unlock };
}

const grantIn = (page: string) =>
  verifyGrant(SECRET, /<iframe[^>]* src="\/c\/([^/"]+)\/"/.exec(page)?.[1] ?? "");
const session = (password = PASSWORD) => ({ Cookie: `af_session=${signSession(SECRET, password)}` });

function fakeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
}

test("page shows title, brand, version list and a sandboxed iframe on the latest version", async () => {
  const { get, id, slug } = await setup({ BRAND_NAME: "Acme", BRAND_LOGO: LOGO });
  const res = await get();
  const page = await res.text();
  expect(res.status).toBe(200);
  expect(page).toContain('<html lang="en">');
  expect(page).toMatch(/<h1[^>]*>Quarterly report<\/h1>/);
  expect(page).toContain("Acme");
  expect(page).toContain('src="/brand/logo"');
  expect(page).not.toContain("data:image");
  expect(page).toMatch(/<option value="1">Version 1<\/option>/);
  expect(page).toMatch(/<option value="2" selected[^>]*>Version 2 \(latest\)<\/option>/);
  expect(page).toContain(`sandbox="${SANDBOX}"`);
  expect(grantIn(page)).toMatchObject({ artifactId: id, slugHash: slugHash(slug), version: 2, write: true });
});

test("without brand settings there is no logo and no empty brand", async () => {
  const page = await (await (await setup()).get()).text();
  expect(page).not.toContain("<img");
  expect(page).not.toContain('class="brand"');
});

test("?v=1 loads version 1 with write: false; the latest has write: true", async () => {
  const { get } = await setup();
  const old = await (await get("?v=1")).text();
  expect(grantIn(old)).toMatchObject({ version: 1, write: false });
  expect(old).toContain("Older version, read-only");

  const latest = await (await get("?v=2")).text();
  expect(grantIn(latest)).toMatchObject({ version: 2, write: true });
  expect(latest).not.toContain("Older version, read-only");
});

test("the version list is left out when there is only one version", async () => {
  const page = await (await (await setup({}, "T", 1)).get()).text();
  expect(page).not.toContain("<select");
});

test("?v=99 and unknown slugs: 404 page in the reviewer's language", async () => {
  const { app, get } = await setup();
  const german = { "Accept-Language": "de-AT,de;q=0.9" };
  const responses = [
    await get("?v=99", german),
    await get("?v=0", german),
    await get("?v=1e0", german),
    await app.request("/a/unknown", { headers: german }),
  ];
  for (const res of responses) {
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    const page = await res.text();
    expect(page).toContain('<html lang="de">');
    expect(page).toContain("Seite nicht gefunden");
  }
});

test("the address with a trailing slash leads to the page and keeps a well-formed version", async () => {
  const { app, get, url } = await setup();
  for (const [query, target] of [
    ["", url],
    ["?v=1", `${url}?v=1`],
    ["?v=//evil.test", url],
    ["?w=1", url],
  ]) {
    const res = await get(`/${query}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(target);
  }
  expect((await app.request("/a/unknown/")).status).toBe(404);
});

test("the logo has its own cacheable address and cannot run scripts when opened directly", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  const logo = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  const { app } = await setup({ BRAND_NAME: "Acme", BRAND_LOGO: logo, REVIEW_PASSWORD: PASSWORD });
  const res = await app.request("/brand/logo");
  expect(await res.text()).toBe(svg);
  expect(Object.fromEntries(res.headers)).toMatchObject({
    "content-type": "image/svg+xml",
    "cache-control": "public, max-age=3600",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  });
  const etag = res.headers.get("etag") ?? "";
  expect((await app.request("/brand/logo", { headers: { "If-None-Match": etag } })).status).toBe(304);
});

test("without a logo its address is not found", async () => {
  expect((await (await setup()).app.request("/brand/logo")).status).toBe(404);
});

test("title and brand name are HTML-escaped", async () => {
  const { get } = await setup({ BRAND_NAME: `<b>"Brand"&` }, `</title><script>alert("1")</script>`);
  const page = await (await get()).text();
  expect(page).not.toContain("<script>");
  expect(page).not.toContain("<b>");
  expect(page).toContain("&lt;b&gt;&quot;Brand&quot;&amp;");
  expect(page).toContain("&lt;/title&gt;&lt;script&gt;alert(&quot;1&quot;)&lt;/script&gt;");
});

test("page CSP allows only own scripts and styles, and frame-ancestors 'none'", async () => {
  const { get } = await setup();
  const load = async () => {
    const res = await get();
    const nonce = /<style nonce="([^"]+)">/.exec(await res.text())?.[1];
    const policy = res.headers.get("content-security-policy") ?? "";
    return { nonce, csp: Object.fromEntries(policy.split("; ").map((d) => d.split(/ (.*)/))) };
  };
  const { nonce, csp } = await load();
  expect(nonce).toBeTruthy();
  expect(csp).toEqual({
    "default-src": "'none'",
    "script-src": "'self'",
    "style-src": `'self' 'nonce-${nonce}'`,
    "img-src": "'self'",
    "connect-src": "'self'",
    "form-action": "'self'",
    "base-uri": "'none'",
    "frame-ancestors": "'none'",
    "frame-src": "'self' https: http: data: blob: mailto: tel: sms:",
  });
  expect((await load()).nonce).not.toBe(nonce);
});

test("page is noindex, no-referrer and no-store, also when it is not found", async () => {
  const { app, get } = await setup();
  for (const res of [await get(), await app.request("/a/unknown")]) {
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "x-robots-tag": "noindex",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  }
});

test("with a password: 200 password form without title, grant or iframe", async () => {
  const { get, url } = await setup({ REVIEW_PASSWORD: PASSWORD });
  const res = await get("?v=1");
  const page = await res.text();
  expect(res.status).toBe(200);
  expect(page).toContain(`action="${url}/unlock"`);
  expect(page).toContain('type="password"');
  expect(page).toContain('name="v" value="1"');
  expect(page).not.toContain("Quarterly report");
  expect(page).not.toContain("/c/");
  expect(page).not.toContain("<iframe");
});

test("a session for an earlier password does not open the page", async () => {
  const { get } = await setup({ REVIEW_PASSWORD: PASSWORD });
  expect(await (await get("", session())).text()).toContain("<iframe");
  expect(await (await get("", session("old password"))).text()).not.toContain("<iframe");
});

test("right password: 303 and an HttpOnly, SameSite=Lax cookie, Secure on https", async () => {
  const { app, unlock, url } = await setup({ REVIEW_PASSWORD: PASSWORD });
  const res = await unlock(PASSWORD);
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(url);
  const [cookie, ...attributes] = (res.headers.get("set-cookie") ?? "").split("; ");
  expect(attributes.sort()).toEqual(["HttpOnly", "Max-Age=2592000", "Path=/", "SameSite=Lax", "Secure"]);
  const page = await app.request(url, { headers: { Cookie: cookie } });
  expect(await page.text()).toContain("<iframe");
});

test("the cookie is not Secure on http", async () => {
  const { unlock } = await setup({ REVIEW_PASSWORD: PASSWORD, PUBLIC_URL: "http://localhost:8080" });
  expect((await unlock(PASSWORD)).headers.get("set-cookie")).not.toContain("Secure");
});

test("unlocking keeps a valid version and drops any other", async () => {
  const { unlock, url } = await setup({ REVIEW_PASSWORD: PASSWORD });
  expect((await unlock(PASSWORD, { v: "1" })).headers.get("location")).toBe(`${url}?v=1`);
  for (const v of ["99", "//evil.test", ""]) {
    expect((await unlock(PASSWORD, { v })).headers.get("location")).toBe(url);
  }
});

test("wrong password: 401; the 11th try within 10 minutes for that slug: 429", async () => {
  fakeClock();
  const { artifacts, app, files, unlock } = await setup({ REVIEW_PASSWORD: PASSWORD });
  for (let i = 0; i < 10; i++) {
    const res = await unlock("wrong");
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Wrong password");
  }
  vi.advanceTimersByTime(60_000);
  const limited = await unlock("wrong");
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("540");
  expect(await limited.text()).toContain("Too many attempts");
  expect((await unlock(PASSWORD)).status).toBe(429);

  const other = await artifacts.create("Other", files);
  const body = new URLSearchParams({ password: PASSWORD });
  expect((await app.request(`/a/${other.slug}/unlock`, { method: "POST", body })).status).toBe(303);

  vi.advanceTimersByTime(540_000);
  expect((await unlock(PASSWORD)).status).toBe(303);
});

test("right passwords do not count as attempts", async () => {
  const { unlock } = await setup({ REVIEW_PASSWORD: PASSWORD });
  for (let i = 0; i < 12; i++) expect((await unlock(PASSWORD)).status).toBe(303);
});

test("a valid session still works while the limit is hit", async () => {
  const { get, unlock } = await setup({ REVIEW_PASSWORD: PASSWORD });
  for (let i = 0; i < 11; i++) await unlock("wrong");
  expect(await (await get("", session())).text()).toContain("<iframe");
});

test("unlock refuses bodies over 4 KB, and unknown slugs before reading them", async () => {
  const { app, unlock } = await setup({ REVIEW_PASSWORD: PASSWORD });
  const password = "x".repeat(5000);
  expect((await unlock(password)).status).toBe(413);
  const unknown = await app.request("/a/unknown/unlock", {
    method: "POST",
    body: new URLSearchParams({ password }),
  });
  expect(unknown.status).toBe(404);
  expect((await app.request("/a/unknown")).status).toBe(404);
});

test("the page carries the notice for an expired link in the reviewer's language", async () => {
  const { get } = await setup();
  const page = await (await get("", { "Accept-Language": "de" })).text();
  expect(page).toContain('data-expired="Diese Seite ist abgelaufen.');
  expect(page).toContain('data-reload="Neu laden"');
});

test("GET latest returns { version } and needs the session", async () => {
  const { app, get } = await setup({ REVIEW_PASSWORD: PASSWORD });
  const refused = await get("/latest");
  expect(refused.status).toBe(401);
  expect(await refused.json()).toHaveProperty("error");
  const res = await get("/latest", session());
  expect(await res.json()).toEqual({ version: 2 });
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect((await app.request("/a/unknown/latest")).status).toBe(404);
});

test("without a password there is no form", async () => {
  const { get, unlock, url } = await setup();
  expect(await (await get()).text()).not.toContain('type="password"');
  expect(await (await get("/latest")).json()).toEqual({ version: 2 });
  const res = await unlock("anything");
  expect(res.headers.get("location")).toBe(url);
  expect(res.headers.get("set-cookie")).toBeNull();
});

test.each([
  ["/review.js", "text/javascript; charset=utf-8"],
  ["/review.css", "text/css; charset=utf-8"],
  ["/widget.js", "text/javascript; charset=utf-8"],
  ["/widget.js.LEGAL.txt", "text/plain; charset=utf-8"],
])("%s is served with an ETag and revalidated", async (path, type) => {
  const { app } = await setup();
  const res = await app.request(path);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe(type);
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect((await res.text()).length).toBeGreaterThan(100);
  const etag = res.headers.get("etag") ?? "";
  expect((await app.request(path, { headers: { "If-None-Match": etag } })).status).toBe(304);
});

test.each(["/widget.js", "/review.js", "/review.css"])(
  "%s is compressed for browsers that take gzip",
  async (path) => {
    const { app } = await setup();
    const get = (headers: Record<string, string> = {}) => app.request(path, { headers });
    const plain = await get();
    const script = Buffer.from(await plain.arrayBuffer());
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toBe("Accept-Encoding");

    const zipped = await get({ "Accept-Encoding": "gzip, deflate, br, zstd" });
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(zipped.headers.get("vary")).toBe("Accept-Encoding");
    expect(zipped.headers.get("content-type")).toBe(plain.headers.get("content-type"));
    expect(gunzipSync(await zipped.arrayBuffer()).equals(script)).toBe(true);

    const tags = [plain, zipped].map((res) => res.headers.get("etag") ?? "");
    expect(tags[0]).not.toBe(tags[1]);
    const again = (encoding: string, tag: string) =>
      get({ "Accept-Encoding": encoding, "If-None-Match": tag });
    const unchanged = await again("gzip", tags[1]);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("vary")).toBe("Accept-Encoding");
    expect((await again("gzip", tags[0])).status).toBe(200);
    for (const refused of ["identity", "br", "gzip;q=0", "identity, gzip;q=0.5"]) {
      expect((await get({ "Accept-Encoding": refused })).headers.get("content-encoding")).toBeNull();
    }
  },
);

test("nothing else is compressed", async () => {
  const { app, get } = await setup({ BRAND_NAME: "Acme", BRAND_LOGO: "data:image/png;base64,iVBORw0KGgo=" });
  const gzip = { "Accept-Encoding": "gzip" };
  const others = [await get("", gzip)];
  for (const path of ["/widget.js.LEGAL.txt", "/brand/logo"])
    others.push(await app.request(path, { headers: gzip }));
  for (const res of others) {
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
  }
});

test("the widget is one file with every language, names its licenses and no source map", async () => {
  const { app } = await setup();
  const script = await (await app.request("/widget.js")).text();
  for (const send of ["Send", "Envoyer", "Senden", "Enviar", "Invia", "Отправить", "送信", "보내기"]) {
    expect(script).toContain(`"popup.submit":"${send}"`);
  }
  expect(script).not.toMatch(/sourceMappingURL|\bimport\(/);
  // An artifact can bring its own, and SitePing would trust it with comments that could not be sent.
  expect(script).not.toMatch(/\blocalStorage\.|\bnavigator\.locks\b/);
  expect(script).toContain("/widget.js.LEGAL.txt");
  const licenses = await (await app.request("/widget.js.LEGAL.txt")).text();
  expect(licenses).toContain("Copyright (c) 2025 NeosiaNexus");
  expect(licenses).toContain("Copyright (c) 2018 Anton Medvedev");
  expect(gzipSync(script).length).toBeLessThan(110 * 1024);
});

test.each(["#2563eb", "#ffffff", "#000000", "#ffe600", "#777777", "#ff0000", "#1a1a40"])(
  "accent %s gets readable text on it and stays readable on both surfaces",
  (color) => {
    const { onAccent, light, dark } = accentColors(color);
    expect(contrast(color, onAccent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light.ink, light.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.ink, dark.surface)).toBeGreaterThanOrEqual(4.5);
  },
);

test.each([
  ["#0f5c4a", "#0f5c4a"],
  ["#2563eb", "#2563eb"],
  ["#ffe600", null],
  ["#ffffff", null],
  ["#ff8800", null],
])("brand color %s: the widget gets one that carries white text", async (brand, expected) => {
  const page = await (await (await setup({ BRAND_COLOR: brand })).get()).text();
  const color = /&quot;color&quot;:&quot;(#[0-9a-f]{6})&quot;/.exec(page)?.[1] ?? "";
  if (expected) expect(color).toBe(expected);
  expect(contrast(color, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  expect(page).toContain(`--accent:${brand}`);
});

test("Limiter counts per key, starts over after the window and forgets the oldest keys", () => {
  fakeClock();
  const limiter = new Limiter(2, 1000);
  expect([limiter.hit("a"), limiter.hit("a"), limiter.hit("a"), limiter.hit("b")]).toEqual([
    true,
    true,
    false,
    true,
  ]);
  expect(limiter.retryAfter("a")).toBe(1);
  expect(limiter.retryAfter("b")).toBe(0);
  vi.advanceTimersByTime(1000);
  expect(limiter.retryAfter("a")).toBe(0);
  expect(limiter.hit("a")).toBe(true);

  limiter.hit("a");
  expect(limiter.retryAfter("a")).toBe(1);
  for (let i = 0; i < 10_000; i++) limiter.hit(`key ${i}`);
  expect(limiter.retryAfter("a")).toBe(0);
});
