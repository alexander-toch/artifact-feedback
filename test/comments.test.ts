import { once } from "node:events";
import { statfs } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect, Socket } from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { PrismaStore } from "@siteping/adapter-prisma";
import { expect, onTestFinished, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts, type StoredFile } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { whenSentOrClosed } from "../src/http.ts";
import { GRANT_HEADER, MAX_COMMENT, MAX_COMMENTS_PER_ARTIFACT, PLACEHOLDER_EMAIL } from "../src/shared.ts";
import { signGrant } from "../src/tokens.ts";
import { testDb } from "./helpers.ts";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, statfs: vi.fn(real.statfs) };
});

const SECRET = "s".repeat(32);
const PUBLIC_URL = "https://example.com";
const DAY = 86_400_000;
const FILES: StoredFile[] = [{ path: "index.html", contentType: "text/html", data: Buffer.from("<p>x</p>") }];

type Thread = {
  id: string;
  message: string;
  status: string;
  authorName: string;
  authorEmail: string;
  permissions: Record<string, boolean>;
  comments: { id: string; body: string; authorName: string; authorEmail: string; authorRole: string }[];
};

// Both bodies as @siteping/widget 0.12.7 sent them from a sandboxed frame.
const feedback = (projectName: string, extra: Record<string, unknown> = {}) => ({
  projectName,
  type: "question",
  message: "Price looks off",
  url: "/index.html",
  urlPattern: null,
  viewport: "1280x760",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/161.0.8219.4 Safari/537.36",
  authorName: "Dana",
  authorEmail: PLACEHOLDER_EMAIL,
  annotations: [
    {
      anchor: {
        cssSelector: "section > div",
        xpath: "/html/body/section[1]/div[1]",
        textSnippet: "Pro plan49 EUR per seat and month",
        textPrefix: "",
        textSuffix: "",
        fingerprint: "2:0:0",
        neighborText: "",
        elementTag: "DIV",
        anchorKey: "pricing",
      },
      rect: {
        xPct: 0.04405286343612335,
        yPct: 0.09858247422680412,
        wPct: 0.44052863436123346,
        hPct: 0.41237113402061853,
      },
      scrollX: 0,
      scrollY: 0,
      viewportW: 1280,
      viewportH: 760,
      devicePixelRatio: 1,
    },
  ],
  clientId: crypto.randomUUID(),
  screenshotDataUrl: null,
  diagnostics: null,
  ...extra,
});

const reply = (projectName: string, feedbackId: string, extra: Record<string, unknown> = {}) => ({
  body: "Agreed, will fix",
  clientId: crypto.randomUUID(),
  authorName: "Dana",
  authorEmail: PLACEHOLDER_EMAIL,
  authorRole: "client",
  projectName,
  feedbackId,
  ...extra,
});

async function setup(bodyIdleMs?: number) {
  const config = loadConfig({ PUBLIC_URL, PUBLISH_TOKEN: "t".repeat(32), SECRET });
  const db = await testDb();
  const artifacts = new Artifacts(db);
  const store = new PrismaStore(db);
  const app = createApp({ config, db, artifacts, comments: store, bodyIdleMs });

  const artifact = async () => {
    const { id, slug } = await artifacts.create("T", FILES);
    const grant = (version = 1, write = true, now = new Date()) =>
      signGrant(SECRET, { artifactId: id, slug, version, write }, now);
    return { id, slug, grant };
  };

  const send = (method: string, grant: string | null, body?: unknown, headers: Record<string, string> = {}) =>
    app.request("/api/siteping", {
      method,
      headers: {
        origin: "null",
        ...(grant === null ? {} : { [GRANT_HEADER]: grant }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body:
        body === undefined
          ? undefined
          : typeof body === "string" || body instanceof Uint8Array
            ? (body as BodyInit)
            : JSON.stringify(body),
    });

  const get = (projectName: string, grant: string | null) =>
    app.request(`/api/siteping?projectName=${projectName}&limit=20&url=%2Findex.html`, {
      headers: { origin: "null", ...(grant === null ? {} : { [GRANT_HEADER]: grant }) },
    });

  const list = async (projectName: string, grant: string) => {
    const res = await get(projectName, grant);
    expect(res.status).toBe(200);
    return ((await res.json()) as { feedbacks: Thread[] }).feedbacks;
  };

  const create = async (projectName: string, grant: string, extra: Record<string, unknown> = {}) => {
    const res = await send("POST", grant, feedback(projectName, extra));
    expect(res.status).toBe(201);
    return (await res.json()) as Thread;
  };

  const rows = () => db.sitepingFeedback.findMany({ include: { comments: true, annotations: true } });

  return { app, db, store, artifacts, artifact, send, get, list, create, rows };
}

test("a write grant can create, list, reply, resolve and reopen", async () => {
  const { artifact, send, list, create } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());

  expect((await send("POST", a.grant(), reply(a.id, id))).status).toBe(201);
  const [thread] = await list(a.id, a.grant());
  expect(thread).toMatchObject({ id, message: "Price looks off", status: "open" });
  expect(thread.comments).toMatchObject([{ body: "Agreed, will fix", authorName: "Dana" }]);
  expect(thread.permissions).toEqual({
    canChangeStatus: true,
    canComment: true,
    canDelete: false,
    canDeleteComment: false,
  });

  for (const status of ["resolved", "open"]) {
    const res = await send("PATCH", a.grant(), { id, projectName: a.id, status });
    expect(res.status).toBe(200);
    expect((await list(a.id, a.grant()))[0].status).toBe(status);
  }
});

test("a read grant can list, and gets 403 for create, reply and resolve", async () => {
  const { artifact, send, list, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  const read = a.grant(1, false);

  const [thread] = await list(a.id, read);
  expect(thread.permissions).toMatchObject({ canChangeStatus: false, canComment: false });

  const writes = [
    await send("POST", read, feedback(a.id)),
    await send("POST", read, reply(a.id, id)),
    await send("PATCH", read, { id, projectName: a.id, status: "resolved" }),
  ];
  for (const res of writes) {
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
  }
  expect(await rows()).toMatchObject([{ status: "open", comments: [] }]);
});

test("no grant, a bad or expired grant, a replaced link or a deleted artifact: 401", async () => {
  const { artifacts, artifact, send, get, create, rows } = await setup();
  const a = await artifact();
  const gone = await artifact();
  const { id } = await create(a.id, a.grant());
  const stale = a.grant();

  const refused = async (grant: string | null, projectName: string) => {
    const responses = [
      await get(projectName, grant),
      await send("POST", grant, feedback(projectName)),
      await send("PATCH", grant, { id, projectName, status: "resolved" }),
      await send("DELETE", grant, { id, projectName }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers.get("access-control-allow-origin")).toBe("null");
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
  };

  await refused(null, a.id);
  await refused(`${stale}x`, a.id);
  await refused(a.grant(1, true, new Date(Date.now() - 3 * DAY)), a.id);
  await artifacts.replaceSlug(a.slug);
  await refused(stale, a.id);
  await artifacts.delete(gone.slug);
  await refused(gone.grant(), gone.id);
  expect(await rows()).toMatchObject([{ status: "open" }]);
});

test("a comment whose artifact is deleted while it is on its way gets the same 401", async () => {
  const { artifacts, artifact, send, rows } = await setup();
  const a = await artifact();
  const count = artifacts.countComments.bind(artifacts);
  vi.spyOn(artifacts, "countComments").mockImplementationOnce(async (id) => {
    const counted = await count(id);
    await artifacts.delete(a.slug);
    return counted;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());

  const res = await send("POST", a.grant(), feedback(a.id));
  expect(res.status).toBe(401);
  expect(res.headers.get("access-control-allow-origin")).toBe("null");
  expect(await res.json()).toEqual(await (await send("POST", a.grant(), feedback(a.id))).json());
  expect(await rows()).toEqual([]);
});

test("a grant for A reaches nothing of B", async () => {
  const { artifact, send, get, create, rows } = await setup();
  const a = await artifact();
  const b = await artifact();
  const secret = feedback(b.id, { message: "secret of B" });
  const thread = (await (await send("POST", b.grant(), secret)).json()) as Thread;
  const comment = reply(b.id, thread.id);
  await send("POST", b.grant(), comment);
  const own = await create(a.id, a.grant());
  const before = await rows();

  const claimingB = [
    await get(b.id, a.grant()),
    await send("POST", a.grant(), feedback(b.id)),
    await send("POST", a.grant(), reply(b.id, thread.id)),
    await send("PATCH", a.grant(), { id: thread.id, projectName: b.id, status: "resolved" }),
    await send("DELETE", a.grant(), { id: thread.id, projectName: b.id }),
  ];
  expect(claimingB.map((res) => res.status)).toEqual([403, 403, 403, 403, 403]);

  // Its own project name with B's ids.
  const byId = [
    await send("POST", a.grant(), reply(a.id, thread.id)),
    await send("PATCH", a.grant(), { id: thread.id, projectName: a.id, status: "resolved" }),
  ];
  expect(byId.map((res) => res.status)).toEqual([404, 404]);

  // B's clientIds, which make the store find B's records.
  const replayed = [
    await send("POST", a.grant(), feedback(a.id, { clientId: secret.clientId })),
    await send("POST", a.grant(), reply(a.id, own.id, { clientId: comment.clientId })),
  ];
  for (const res of replayed) {
    expect(res.status).toBe(409);
    expect(await res.text()).not.toMatch(/secret of B|Agreed/);
  }
  expect(await rows()).toEqual(before);
});

test("reviewers get 403 for deleting feedback, replies or everything", async () => {
  const { artifact, send, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  const { id: commentId } = (await (await send("POST", a.grant(), reply(a.id, id))).json()) as { id: string };

  for (const body of [
    { id, projectName: a.id },
    { projectName: a.id, feedbackId: id, commentId },
    { projectName: a.id, deleteAll: true },
  ]) {
    expect((await send("DELETE", a.grant(), body)).status).toBe(403);
  }
  expect(await rows()).toMatchObject([{ comments: [{ id: commentId }] }]);
});

test("what a reviewer claims about themselves is replaced", async () => {
  const { artifact, send, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant(), {
    authorName: ` Da\u0000na${"x".repeat(100)}`,
    authorEmail: "dana@corp.test",
    urlPattern: "v9",
    status: "resolved",
    screenshotDataUrl: "data:image/png;base64,AAAA",
    screenshotRegion: { xPct: 0, yPct: 0, wPct: 1, hPct: 1 },
    diagnostics: { console: [{ level: "error", timestamp: "now", message: "token=1" }], network: [] },
  });
  const res = await send(
    "POST",
    a.grant(),
    reply(a.id, id, { authorName: "  \u0007 ", authorEmail: "dana@corp.test", authorRole: "team" }),
  );
  expect(res.status).toBe(201);

  const [stored] = await rows();
  expect(stored).toMatchObject({
    authorName: `Dana${"x".repeat(76)}`,
    authorEmail: PLACEHOLDER_EMAIL,
    urlPattern: "v1",
    status: "open",
    userAgent: "",
    screenshotUrl: null,
    screenshotRegion: null,
    diagnostics: null,
    comments: [{ authorName: "Guest", authorEmail: PLACEHOLDER_EMAIL, authorRole: "client" }],
  });
});

test("a page url must be a path of at most 500 characters", async () => {
  const { artifact, send, create, rows } = await setup();
  const a = await artifact();
  const bad = [
    `/${"a".repeat(500)}`,
    "https://evil.test/",
    "index.html",
    "javascript:alert(1)",
    "//evil.test/x",
    "/\\evil.test/x",
    // Browsers drop tabs and line breaks before they read the address.
    "/\t/evil.test/x",
  ];
  for (const url of bad) {
    const res = await send("POST", a.grant(), feedback(a.id, { url }));
    expect(res.status, url).toBe(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(await res.json()).toEqual({ error: expect.stringContaining("url") });
  }
  expect(await rows()).toEqual([]);
  await create(a.id, a.grant(), { url: `/${"a".repeat(499)}` });
});

test("viewing v2 shows a v1 comment as '[v1] text' and a v2 comment as is", async () => {
  const { artifacts, artifact, send, list, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant(1));
  await artifacts.publish(a.slug, FILES, { base: 1, force: false });
  const newer = await create(a.id, a.grant(2), { message: "Now fine" });
  expect(newer.message).toBe("Now fine");

  const messages = async (grant: string) => (await list(a.id, grant)).map((f) => f.message).sort();
  expect(await messages(a.grant(2))).toEqual(["Now fine", "[v1] Price looks off"]);
  expect(await messages(a.grant(1, false))).toEqual(["Price looks off", "[v2] Now fine"]);

  const patched = await send("PATCH", a.grant(2), { id, projectName: a.id, status: "resolved" });
  expect(((await patched.json()) as Thread).message).toBe("[v1] Price looks off");
  expect((await rows()).map((f) => f.message).sort()).toEqual(["Now fine", "Price looks off"]);
});

test("emails are never returned", async () => {
  const { db, artifact, send, get, create } = await setup();
  const a = await artifact();
  const thread = await create(a.id, a.grant());
  const replied = await send("POST", a.grant(), reply(a.id, thread.id));
  // An address the routes would never store, so a leak cannot hide behind the placeholder.
  await db.sitepingFeedback.updateMany({ data: { authorEmail: "real@corp.test" } });
  await db.sitepingComment.updateMany({ data: { authorEmail: "real@corp.test" } });

  const patched = await send("PATCH", a.grant(), { id: thread.id, projectName: a.id, status: "resolved" });
  const bodies = [
    JSON.stringify(thread),
    await replied.text(),
    await patched.text(),
    await (await get(a.id, a.grant())).text(),
  ];
  for (const body of bodies) {
    expect(body).toContain('"authorEmail":""');
    expect(body).not.toMatch(/@/);
  }
});

test("Origin null and the public URL are allowed, another origin is refused", async () => {
  const { app, artifact, send, rows } = await setup();
  const a = await artifact();
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());

  const preflight = (origin: string) =>
    app.request("/api/siteping", {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "content-type,x-artifact-grant",
      },
    });

  for (const origin of ["null", PUBLIC_URL]) {
    const res = await preflight(origin);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("x-artifact-grant");
    expect(res.headers.get("access-control-allow-headers")).toContain("Content-Type");
    expect(res.headers.get("access-control-allow-methods")).toContain("PATCH");
    expect((await send("POST", a.grant(), feedback(a.id), { origin })).status).toBe(201);
  }

  const refused = await preflight("https://evil.test");
  expect(refused.headers.get("access-control-allow-origin")).toBeNull();
  const res = await send("POST", a.grant(), feedback(a.id), { origin: "https://evil.test" });
  expect(res.status).toBe(403);
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
  expect(await rows()).toHaveLength(2);
});

test("creating and replying updates lastActivityAt; listing, resolving and refused comments do not", async () => {
  const { db, artifact, send, list } = await setup();
  const a = await artifact();
  const age = () => db.artifact.updateMany({ data: { lastActivityAt: new Date(0) } });
  const active = async () => (await db.artifact.findFirstOrThrow()).lastActivityAt.getTime() > 0;

  const created = feedback(a.id);
  await age();
  const { id } = (await (await send("POST", a.grant(), created)).json()) as Thread;
  expect(await active()).toBe(true);

  const replied = reply(a.id, id);
  await age();
  await send("POST", a.grant(), replied);
  expect(await active()).toBe(true);

  await age();
  await list(a.id, a.grant());
  expect((await send("PATCH", a.grant(), { id, projectName: a.id, status: "resolved" })).status).toBe(200);
  expect((await send("POST", a.grant(1, false), feedback(a.id))).status).toBe(403);
  expect((await send("POST", a.grant(1, false), reply(a.id, id))).status).toBe(403);
  expect(await active()).toBe(false);
});

test("a reply whose comment is deleted while it is on its way does not look like an expired page", async () => {
  const { db, artifact, send, create } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  await db.$executeRawUnsafe(`CREATE TRIGGER gone BEFORE INSERT ON SitepingComment
    BEGIN DELETE FROM SitepingFeedback WHERE id = NEW.feedbackId; END`);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  expect((await send("POST", a.grant(), reply(a.id, id))).status).toBe(500);
});

test("a write without a grant from a foreign origin leaves no trace in the log", async () => {
  const { app } = await setup();
  const logs = (["log", "warn", "error"] as const).map((kind) => vi.spyOn(console, kind));
  onTestFinished(() => logs.forEach((log) => log.mockRestore()));
  const response = await app.request("/api/siteping", {
    method: "POST",
    headers: { origin: "https://elsewhere.example", "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(401);
  for (const log of logs) expect(log).not.toHaveBeenCalled();
});

test("a new reply by a reviewer reopens a closed comment, a repeated one does not", async () => {
  const { db, artifacts, artifact, send, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  await create(a.id, a.grant(), { message: "Another" });
  const close = (status: string) =>
    db.sitepingFeedback.updateMany({ data: { status, resolvedAt: new Date() } });

  for (const status of ["resolved", "wont_fix"]) {
    await close(status);
    const answer = reply(a.id, id);
    expect((await send("POST", a.grant(), answer)).status).toBe(201);
    const [first, second] = await rows();
    expect(first).toMatchObject({ status: "open", resolvedAt: null });
    expect(second).toMatchObject({ status, resolvedAt: expect.any(Date) });
    expect((await artifacts.list())[0].openComments).toBe(1);

    await close(status);
    expect((await send("POST", a.grant(), answer)).status).toBe(201);
    expect((await rows())[0]).toMatchObject({ status, resolvedAt: expect.any(Date) });
  }
});

test("a reply leaves a comment that is in progress as it is", async () => {
  const { store, artifact, send, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  await store.updateFeedback(id, { status: "in_progress", resolvedAt: null });
  await send("POST", a.grant(), reply(a.id, id));
  expect(await rows()).toMatchObject([{ status: "in_progress" }]);
});

test("the artifact counts as active before a comment or reply is stored", async () => {
  const { db, app, artifact, send, create } = await setup();
  const a = await artifact();
  const age = () => db.artifact.updateMany({ data: { lastActivityAt: new Date(0) } });
  for (const table of ["SitepingFeedback", "SitepingComment"]) {
    await db.$executeRawUnsafe(`CREATE TRIGGER early_${table} BEFORE INSERT ON ${table}
      WHEN (SELECT lastActivityAt FROM Artifact) < '2000-01-01' BEGIN SELECT RAISE(ABORT, 'stored too early'); END`);
  }

  await age();
  const { id } = await create(a.id, a.grant());
  await age();
  expect((await send("POST", a.grant(), reply(a.id, id))).status).toBe(201);
  await age();
  const team = await app.request(`/api/feedback/${id}/replies`, {
    method: "POST",
    headers: { authorization: `Bearer ${"t".repeat(32)}` },
    body: JSON.stringify({ message: "Done" }),
  });
  expect(team.status).toBe(201);
});

test("the 61st write within a minute for one artifact: 429", async () => {
  const { artifact, send, list, create } = await setup();
  const a = await artifact();
  const b = await artifact();
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());

  // Unauthenticated writes do not use up the budget.
  for (let i = 0; i < 5; i++) await send("PATCH", null, {});
  const { id } = await create(a.id, a.grant());
  const patch = { id, projectName: a.id, status: "resolved" };
  for (let i = 0; i < 58; i++) expect((await send("PATCH", a.grant(), patch)).status).toBe(200);
  expect((await send("DELETE", a.grant(), { id, projectName: a.id })).status).toBe(403);

  for (const method of ["POST", "PATCH", "DELETE"]) {
    const res = await send(method, a.grant(), patch);
    expect(res.status, method).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(res.headers.get("access-control-expose-headers")).toContain("Retry-After");
    expect(await res.json()).toEqual({ error: expect.any(String) });
  }
  await list(a.id, a.grant());
  await create(b.id, b.grant());

  vi.advanceTimersByTime(60_000);
  expect((await send("PATCH", a.grant(), patch)).status).toBe(200);
});

test("a body over 64 KB is refused with 413, with or without a Content-Length", async () => {
  const { app, artifact, send, rows } = await setup();
  const a = await artifact();
  const body = JSON.stringify(feedback(a.id, { padding: "x".repeat(64 * 1024) }));
  const chunked = () =>
    app.request("/api/siteping", {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json", [GRANT_HEADER]: a.grant() },
      body: new Blob([body]).stream(),
      duplex: "half",
    } as RequestInit);

  for (const res of [
    await send("POST", a.grant(), body, { "content-length": String(Buffer.byteLength(body)) }),
    await chunked(),
  ]) {
    expect(res.status).toBe(413);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
  }
  expect(await rows()).toEqual([]);
});

test("a body that stops arriving is refused with 408", async () => {
  const { app, artifact } = await setup(50);
  const a = await artifact();
  const res = await app.request("/api/siteping", {
    method: "POST",
    headers: { origin: "null", "content-type": "application/json", [GRANT_HEADER]: a.grant() },
    body: new ReadableStream({ start: (controller) => controller.enqueue(Buffer.from("{")) }),
    duplex: "half",
  } as RequestInit);
  expect(res.status).toBe(408);
  expect(res.headers.get("access-control-allow-origin")).toBe("null");
});

test("an unexpected failure is a JSON 500 the widget can read", async () => {
  const { artifacts, artifact, get } = await setup();
  const a = await artifact();
  vi.spyOn(artifacts, "isCurrent").mockRejectedValue(new Error("disk gone"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());

  const res = await get(a.id, a.grant());
  expect(res.status).toBe(500);
  expect(res.headers.get("access-control-allow-origin")).toBe("null");
  expect(await res.json()).toEqual({ error: "Internal server error" });
  expect(log.mock.calls).toEqual([["GET /api/siteping", expect.any(Error)]]);
});

// Rows the routes did not write, to get near the limits quickly.
const seedRow = (projectName: string, clientId: string, message = "m") => ({
  projectName,
  type: "bug",
  message,
  url: "/index.html",
  urlPattern: "v1",
  viewport: "1x1",
  userAgent: "",
  authorName: "a",
  authorEmail: PLACEHOLDER_EMAIL,
  clientId,
});
const seedReply = (feedbackId: string, clientId: string) => ({
  feedbackId,
  body: "b",
  authorName: "a",
  authorEmail: PLACEHOLDER_EMAIL,
  authorRole: "client",
  clientId,
});

test("one artifact collects at most 1000 comments and replies through reviewers", async () => {
  const { db, artifact, send, list, create, rows } = await setup();
  const a = await artifact();
  const b = await artifact();
  await db.sitepingFeedback.createMany({
    data: Array.from({ length: 500 }, (_, i) => seedRow(a.id, `seed-${i}`)),
  });
  const { id } = await db.sitepingFeedback.findFirstOrThrow();
  await db.sitepingComment.createMany({
    data: Array.from({ length: 499 }, (_, i) => seedReply(id, `reply-${i}`)),
  });
  expect(MAX_COMMENTS_PER_ARTIFACT).toBe(1000);
  await create(a.id, a.grant());

  for (const body of [feedback(a.id), reply(a.id, id)]) {
    const res = await send("POST", a.grant(), body);
    expect(res.status).toBe(409);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(await res.json()).toEqual({ error: expect.stringContaining("1000 comments") });
  }
  expect((await send("POST", a.grant(1, false), feedback(a.id))).status).toBe(403);
  expect(await rows()).toHaveLength(501);

  await list(a.id, a.grant());
  for (const status of ["resolved", "open"]) {
    expect((await send("PATCH", a.grant(), { id, projectName: a.id, status })).status).toBe(200);
  }
  await create(b.id, b.grant());
});

test("a replay at the limit is answered, and says nothing about another artifact", async () => {
  const { db, artifact, send, create, rows } = await setup();
  const a = await artifact();
  const b = await artifact();
  const first = feedback(a.id);
  const { id } = (await (await send("POST", a.grant(), first)).json()) as Thread;
  const answer = reply(a.id, id);
  await send("POST", a.grant(), answer);
  const other = feedback(b.id);
  const theirs = (await (await send("POST", b.grant(), other)).json()) as Thread;
  const theirReply = reply(b.id, theirs.id);
  await send("POST", b.grant(), theirReply);
  await db.sitepingFeedback.createMany({
    data: Array.from({ length: MAX_COMMENTS_PER_ARTIFACT - 2 }, (_, i) => seedRow(a.id, `seed-${i}`)),
  });
  const before = await rows();

  for (const body of [first, answer]) expect((await send("POST", a.grant(), body)).status).toBe(201);

  const unknown = await (await send("POST", a.grant(), feedback(a.id))).text();
  for (const body of [
    feedback(a.id, { clientId: other.clientId }),
    reply(a.id, id, { clientId: theirReply.clientId }),
    // A clientId of this artifact, but of the other kind, would create something.
    feedback(a.id, { clientId: answer.clientId }),
    reply(a.id, id, { clientId: first.clientId }),
  ]) {
    const res = await send("POST", a.grant(), body);
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(unknown);
  }
  expect(await rows()).toEqual(before);
  await create(b.id, b.grant());
});

test("a clientId SitePing refuses is not looked up at the limit", async () => {
  const { db, artifacts, artifact, send, create } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  await db.sitepingFeedback.createMany({
    data: Array.from({ length: MAX_COMMENTS_PER_ARTIFACT }, (_, i) => seedRow(a.id, `seed-${i}`)),
  });
  const lookup = vi.spyOn(artifacts, "hasClientId");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());

  const clientId = "\ud800";
  for (const body of [feedback(a.id, { clientId }), reply(a.id, id, { clientId })]) {
    const res = await send("POST", a.grant(), body);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("clientId must be alphanumeric");
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

test("a comment or reply has at most 2000 characters", async () => {
  const { artifact, send, create, rows } = await setup();
  const a = await artifact();
  expect(MAX_COMMENT).toBe(2000);
  const { id } = await create(a.id, a.grant(), { message: "m".repeat(2000) });
  expect((await send("POST", a.grant(), reply(a.id, id, { body: ` ${"b".repeat(2000)} ` }))).status).toBe(
    201,
  );

  for (const body of [
    feedback(a.id, { message: "m".repeat(2001) }),
    reply(a.id, id, { body: "b".repeat(2001) }),
  ]) {
    const res = await send("POST", a.grant(), body);
    expect(res.status).toBe(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(await res.json()).toEqual({ error: expect.stringContaining("2000 characters") });
  }
  expect(await rows()).toMatchObject([{ comments: [{}] }]);
});

test("control characters are stripped from comments and replies, except tab and newline", async () => {
  const { artifact, send, create, rows } = await setup();
  const a = await artifact();
  const dirty = "\u0000a\u0007\u{E0041}\u{E007F}b\r\nc\td\re\u007f\u0085f\u001b[0m\n";
  const thread = await create(a.id, a.grant(), { message: dirty });
  const res = await send("POST", a.grant(), reply(a.id, thread.id, { body: dirty }));
  expect(res.status).toBe(201);

  expect(thread.message).toBe("ab\nc\tdef[0m\n");
  expect(((await res.json()) as { body: string }).body).toBe("ab\nc\tdef[0m");
  expect(await rows()).toMatchObject([{ message: "ab\nc\tdef[0m\n", comments: [{ body: "ab\nc\tdef[0m" }] }]);
});

test("the 2000 characters are counted after stripping", async () => {
  const { artifact, send, create } = await setup();
  const a = await artifact();
  const padding = "\u0001".repeat(3000);
  const { id } = await create(a.id, a.grant(), { message: `${padding}${"m".repeat(2000)}` });
  await create(a.id, a.grant(), { message: "a\r\n".repeat(1000) });
  expect((await send("POST", a.grant(), reply(a.id, id, { body: `${padding}b` }))).status).toBe(201);
  const over = await send("POST", a.grant(), feedback(a.id, { message: `${padding}${"m".repeat(2001)}` }));
  expect(over.status).toBe(400);
});

test("a comment or reply with nothing left after stripping is 400", async () => {
  const { artifact, send, create, rows } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  for (const text of ["", "\u0001\u0002", " \r\n\u0007\t "]) {
    for (const body of [feedback(a.id, { message: text }), reply(a.id, id, { body: text })]) {
      const res = await send("POST", a.grant(), body);
      expect(res.status).toBe(400);
      expect(res.headers.get("access-control-allow-origin")).toBe("null");
      expect(await res.json()).toEqual({ error: expect.stringContaining("needs some text") });
    }
  }
  expect(await rows()).toMatchObject([{ comments: [] }]);
});

test("only the first annotation of a comment is kept", async () => {
  const { artifact, create, rows } = await setup();
  const a = await artifact();
  const [first] = feedback(a.id).annotations;
  const second = { ...first, anchor: { ...first.anchor, cssSelector: "second" } };
  await create(a.id, a.grant(), { annotations: [first, second, second] });
  expect((await rows())[0].annotations).toMatchObject([{ cssSelector: "section > div" }]);
});

test("a place that SitePing would not write is not stored, and the comment is", async () => {
  const { artifact, create, rows } = await setup();
  const a = await artifact();
  const [annotation] = feedback(a.id).annotations;
  const xpath = "//*[count(//*[count(//*[count(//*)>0])>0])>0]";
  await create(a.id, a.grant(), {
    annotations: [{ ...annotation, anchor: { ...annotation.anchor, xpath } }],
  });
  expect(await rows()).toMatchObject([
    {
      message: "Price looks off",
      annotations: [{ xpath: "/..", cssSelector: "section > div", elementTag: "DIV", anchorKey: "pricing" }],
    },
  ]);
});

test("the url is checked on what SitePing reads, whatever the bytes", async () => {
  const { artifact, send, rows } = await setup();
  const a = await artifact();
  const json = (url: string) => JSON.stringify(feedback(a.id, { url }));
  const post = (body: string | Uint8Array) => send("POST", a.grant(), body);
  // The url is written where the marker stands, byte for byte.
  const withByte = (body: string) => Buffer.from(body.replace("@", "\u00ff"), "latin1");

  const refused: (string | Uint8Array)[] = [
    `\uFEFF${json("javascript:alert(1)")}`,
    `\uFEFF${json("https://evil.test/")}`,
    `\uFEFF\uFEFF${json("javascript:alert(1)")}`,
    `${json("/ok").slice(0, -1)},"url":"https://evil.test/"}`,
    withByte(json("@/index.html")),
    withByte(`@${json("/ok")}`),
    "{",
    "",
    `${"[".repeat(30_000)}${"]".repeat(30_000)}`,
  ];
  for (const body of refused) {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
  }
  expect(await rows()).toEqual([]);

  const accepted = [
    `\uFEFF${json("/bom")}`,
    `${json("https://evil.test/").slice(0, -1)},"url":"/last-wins"}`,
    withByte(json("/bad-byte-@")),
  ];
  for (const body of accepted) expect((await post(body)).status).toBe(201);
  expect((await rows()).map((row) => row.url).sort()).toEqual(["/bad-byte-\uFFFD", "/bom", "/last-wins"]);
});

test("an unchanged list is answered with 304, any change with the new one", async () => {
  const { app, artifact, send, create } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  const get = (headers: Record<string, string> = {}, grant = a.grant(), projectName = a.id) =>
    app.request(`/api/siteping?projectName=${projectName}`, {
      headers: { origin: "null", [GRANT_HEADER]: grant, ...headers },
    });

  const first = await get();
  const tag = first.headers.get("etag") ?? "";
  expect(tag).toMatch(/^"[^"]+"$/);
  expect(await first.json()).toMatchObject({ total: 1, feedbacks: [{ id }] });
  // A proxy that compresses makes the tag a weak one.
  for (const sent of [tag, `W/${tag}`]) {
    const same = await get({ "If-None-Match": sent });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    for (const res of [first, same]) {
      expect(res.headers.get("etag")).toBe(tag);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("access-control-allow-origin")).toBe("null");
      expect(res.headers.get("access-control-expose-headers")).toBe("X-Siteping-Protocol, ETag");
    }
  }

  // Another version sees another text, a read grant other permissions.
  for (const grant of [a.grant(2), a.grant(1, false)]) {
    expect((await get({ "If-None-Match": tag }, grant)).status).toBe(200);
  }
  await send("POST", a.grant(), reply(a.id, id));
  const changed = await get({ "If-None-Match": tag });
  expect(changed.status).toBe(200);
  expect(changed.headers.get("etag")).not.toBe(tag);
});

test("a 304 needs the same access as the list", async () => {
  const { app, artifacts, artifact, get } = await setup();
  const a = await artifact();
  const b = await artifact();
  const tag = (await get(a.id, a.grant())).headers.get("etag") ?? "";
  const status = async (grant: string) =>
    (
      await app.request(`/api/siteping?projectName=${a.id}&limit=20&url=%2Findex.html`, {
        headers: { origin: "null", [GRANT_HEADER]: grant, "If-None-Match": tag },
      })
    ).status;
  const grant = a.grant();
  expect(await status(grant)).toBe(304);
  expect(await status(b.grant())).toBe(403);
  expect(await status(a.grant(1, true, new Date(Date.now() - 3 * DAY)))).toBe(401);
  await artifacts.replaceSlug(a.slug);
  expect(await status(grant)).toBe(401);
});

test("the preflight allows If-None-Match", async () => {
  const { app } = await setup();
  const res = await app.request("/api/siteping", {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "GET",
      "access-control-request-headers": "if-none-match,x-artifact-grant",
    },
  });
  expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("if-none-match");
});

test("list responses are built one at a time", async () => {
  const { store, artifact, get } = await setup();
  const a = await artifact();
  const b = await artifact();
  let building = 0;
  let most = 0;
  const original = store.getFeedbacks.bind(store);
  vi.spyOn(store, "getFeedbacks").mockImplementation(async (query) => {
    most = Math.max(most, ++building);
    await sleep(10);
    building--;
    return original(query);
  });

  const responses = await Promise.all([a, b, a, b, a].map(async (x) => get(x.id, x.grant())));
  expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
  expect(most).toBe(1);
});

test("a list that fails gives its place back", async () => {
  const { store, artifact, get } = await setup();
  const a = await artifact();
  vi.spyOn(store, "getFeedbacks").mockRejectedValue(new Error("disk gone"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  for (let i = 0; i < 15; i++) expect((await get(a.id, a.grant())).status).toBe(500);
});

test("a place is given back once, also for a response that never ends", async () => {
  const watch = () => {
    const socket = new Socket();
    // Silent, as Node 22 leaves a response that is queued behind another one.
    const response = new PassThrough();
    const done = vi.fn();
    whenSentOrClosed(socket, response as unknown as ServerResponse, done);
    return { socket, response, done };
  };

  const closed = watch();
  closed.socket.emit("close");
  expect(closed.done).toHaveBeenCalledOnce();

  const sent = watch();
  sent.response.resume().end();
  await once(sent.response, "close");
  sent.socket.emit("close");
  expect(sent.done).toHaveBeenCalledOnce();
  expect(sent.socket.listenerCount("close")).toBe(0);

  const gone = new Socket().destroy();
  const done = vi.fn();
  whenSentOrClosed(gone, new PassThrough() as unknown as ServerResponse, done);
  expect(done).toHaveBeenCalledOnce();
});

// Node's own socket listener closes the response first, so both listeners see the same close.
test("a place is given back once when the client leaves before the answer", async () => {
  const done = vi.fn();
  const server = createServer((req, res) => whenSentOrClosed(req.socket, res, done)).listen(0, "127.0.0.1");
  onTestFinished(() => void server.close());
  await once(server, "listening");
  const received = once(server, "request");
  const client = connect((server.address() as AddressInfo).port, "127.0.0.1");
  client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
  const [request] = (await received) as [IncomingMessage];
  const closed = once(request.socket, "close");
  client.destroy();
  await closed;
  expect(done).toHaveBeenCalledOnce();
});

test("a comment on a full disk is a 507 and logged as such", async () => {
  const { db, artifact, send, list, create } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  const [{ page_count }] = await db.$queryRawUnsafe<[{ page_count: bigint }]>("PRAGMA page_count");
  await db.$queryRawUnsafe(`PRAGMA max_page_count = ${page_count}`);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());

  let res: Response;
  do res = await send("POST", a.grant(), feedback(a.id, { message: "m".repeat(MAX_COMMENT) }));
  while (res.status === 201);

  expect(res.status).toBe(507);
  expect(res.headers.get("access-control-allow-origin")).toBe("null");
  expect(((await res.json()) as { error: string }).error).toMatch(/^The server's disk is almost full/);
  expect(log).toHaveBeenLastCalledWith("The disk is full or almost full", expect.any(Error));
  const body = { id, projectName: a.id, status: "resolved" };
  expect((await send("PATCH", a.grant(), body)).status).toBe(200);
  expect((await list(a.id, a.grant())).find((each) => each.id === id)?.status).toBe("resolved");
});

test("comments and replies are refused below half the reserve, and the rest still works", async () => {
  const { artifact, send, list } = await setup();
  const a = await artifact();
  const first = feedback(a.id);
  const { id } = (await (await send("POST", a.grant(), first)).json()) as Thread;
  const answer = reply(a.id, id);
  await send("POST", a.grant(), answer);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    log.mockRestore();
    vi.mocked(statfs).mockReset();
  });
  const free = (bavail: number) =>
    vi.mocked(statfs).mockResolvedValue({ bsize: 1024, blocks: 1e9, bavail: bavail * 1024 } as never);

  free(51);
  for (const body of [feedback(a.id), reply(a.id, id)])
    expect((await send("POST", a.grant(), body)).status).toBe(201);

  free(49);
  for (const body of [feedback(a.id), reply(a.id, id)]) {
    const res = await send("POST", a.grant(), body);
    expect(res.status).toBe(507);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(((await res.json()) as { error: string }).error).toMatch(/^The server's disk is almost full/);
  }
  // Repeated after a lost answer, they add nothing.
  for (const body of [first, answer]) expect((await send("POST", a.grant(), body)).status).toBe(201);
  const update = { id, projectName: a.id, status: "resolved" };
  expect((await send("PATCH", a.grant(), update)).status).toBe(200);
  expect(await list(a.id, a.grant())).toHaveLength(2);
});

// Over real sockets, because only they know when a response has been sent.
async function listening(bodyIdleMs?: number) {
  const context = await setup(bodyIdleMs);
  const server = serve({ fetch: context.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const sockets: Socket[] = [];
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  });

  // Big enough that a client which does not read leaves the response unfinished.
  const big = async () => {
    const a = await context.artifact();
    await context.db.sitepingFeedback.createMany({
      data: Array.from({ length: 50 }, (_, i) => seedRow(a.id, `${a.id}-${i}`, "m".repeat(200_000))),
    });
    return a;
  };
  const request = (a: { id: string; grant: () => string }) =>
    `GET /api/siteping?projectName=${a.id} HTTP/1.1\r\nHost: x\r\nOrigin: null\r\n${GRANT_HEADER}: ${a.grant()}\r\n\r\n`;
  const open = async (bytes: string) => {
    const socket = connect(port, "127.0.0.1");
    sockets.push(socket);
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(bytes);
    return socket;
  };
  // Reads the start of the answer and nothing more.
  const unread = async (a: Parameters<typeof request>[0]) => {
    const socket = await open(request(a));
    const [head] = (await once(socket, "data")) as [Buffer];
    socket.pause();
    return { socket, head: head.toString() };
  };
  const status = async (a: Parameters<typeof request>[0]) => (await unread(a)).head.slice(9, 12);
  const hold = async (a: Parameters<typeof request>[0], count = 4) => {
    const taken = await Promise.all(Array.from({ length: count }, () => unread(a)));
    expect(taken.map((t) => t.head.slice(9, 12))).toEqual(Array(count).fill("200"));
    return taken;
  };

  return { ...context, sockets, big, request, open, unread, status, hold };
}

test("the 5th unfinished list of one artifact and the 7th in total are 429", async () => {
  const { big, unread, status, hold } = await listening();
  const [a, b, c] = [await big(), await big(), await big()];
  const taken = await hold(a);

  const refused = await unread(a);
  expect(refused.head).toMatch(/^HTTP\/1.1 429/);
  expect(refused.head).toMatch(/retry-after: 1\r/i);
  expect(refused.head).toMatch(/access-control-allow-origin: null/i);
  expect(refused.head).toMatch(/access-control-expose-headers: .*Retry-After/i);

  await hold(b, 2);
  expect(await status(c)).toBe("429");

  taken[0].socket.destroy();
  await vi.waitFor(async () => expect(await status(c)).toBe("200"), { timeout: 4000 });
}, 15_000);

test("a list that has been sent gives its place back", async () => {
  const { artifact, create, open, request } = await listening();
  const a = await artifact();
  await create(a.id, a.grant());
  // Twenty on one connection that stays open, each read before the next is sent.
  const socket = await open(request(a));
  for (let i = 0; i < 20; i++) {
    const [head] = (await once(socket, "data")) as [Buffer];
    expect(head.toString()).toMatch(/^HTTP\/1.1 200/);
    socket.write(request(a));
  }
});

test("an unchanged list takes no place, even while its answer waits behind an unread one", async () => {
  const { app, big, artifact, open, request, status } = await listening();
  const [a, b] = [await big(), await artifact()];
  const res = await app.request(`/api/siteping?projectName=${b.id}`, {
    headers: { origin: "null", [GRANT_HEADER]: b.grant() },
  });
  const unchanged = request(b).replace(/\r\n$/, `If-None-Match: ${res.headers.get("etag")}\r\n\r\n`);
  for (let i = 0; i < 2; i++) {
    const socket = await open(request(a) + unchanged.repeat(4));
    await once(socket, "data");
    socket.pause();
  }
  await sleep(300);
  expect(await status(b)).toBe("200");
}, 10_000);

test("clients that give up early leave no place taken", async () => {
  const { big, open, request, sockets, hold } = await listening();
  const [a, b] = [await big(), await big()];
  await Promise.all(
    Array.from({ length: 40 }, async (_, i) => {
      const socket = await open(request(a));
      await sleep(i % 8);
      socket.destroy();
    }),
  );
  // Also requests queued behind each other, whose responses never get the connection.
  for (let i = 0; i < 3; i++) {
    const socket = await open(request(a).repeat(10));
    await once(socket, "data");
    socket.destroy();
  }
  sockets.length = 0;
  await sleep(300);
  await hold(a);
  await hold(b, 2);
}, 20_000);

test("a response the client stops reading is closed, which gives its place back", async () => {
  const { big, status, hold } = await listening(200);
  const a = await big();
  await hold(a);
  await vi.waitFor(async () => expect(await status(a)).toBe("200"), { timeout: 3000, interval: 100 });
}, 10_000);
