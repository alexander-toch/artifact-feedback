import { PrismaStore } from "@siteping/adapter-prisma";
import { expect, onTestFinished, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts, type StoredFile } from "../src/artifacts.ts";
import { MAX_COMMENTS_PER_ARTIFACT } from "../src/comments.ts";
import { loadConfig } from "../src/config.ts";
import { GRANT_HEADER, PLACEHOLDER_EMAIL } from "../src/shared.ts";
import { signGrant } from "../src/tokens.ts";
import { testDb } from "./helpers.ts";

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
  const app = createApp({ config, artifacts, comments: new PrismaStore(db), bodyIdleMs });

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
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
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

  return { app, db, artifacts, artifact, send, get, list, create, rows };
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
  for (const url of [`/${"a".repeat(500)}`, "https://evil.test/", "index.html", "javascript:alert(1)"]) {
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

test("creating and replying updates lastActivityAt; listing, resolving and replays do not", async () => {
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
  expect((await send("POST", a.grant(), created)).status).toBe(201);
  expect((await send("POST", a.grant(), replied)).status).toBe(201);
  expect(await active()).toBe(false);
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

test("a body over 256 KB is refused with 413, with or without a Content-Length", async () => {
  const { app, artifact, send, rows } = await setup();
  const a = await artifact();
  const body = JSON.stringify(feedback(a.id, { padding: "x".repeat(256 * 1024) }));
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
  expect(log).toHaveBeenCalledOnce();
});

test("one artifact collects at most 2000 comments and replies through reviewers", async () => {
  const { db, artifact, send, list, create, rows } = await setup();
  const a = await artifact();
  const b = await artifact();
  const row = (i: number) => ({
    projectName: a.id,
    type: "bug",
    message: "m",
    url: "/index.html",
    urlPattern: "v1",
    viewport: "1x1",
    userAgent: "",
    authorName: "a",
    authorEmail: PLACEHOLDER_EMAIL,
    clientId: `seed-${i}`,
  });
  await db.sitepingFeedback.createMany({ data: Array.from({ length: 1000 }, (_, i) => row(i)) });
  const { id } = await db.sitepingFeedback.findFirstOrThrow();
  await db.sitepingComment.createMany({
    data: Array.from({ length: 999 }, (_, i) => ({
      feedbackId: id,
      body: "b",
      authorName: "a",
      authorEmail: PLACEHOLDER_EMAIL,
      authorRole: "team",
      clientId: `reply-${i}`,
    })),
  });
  expect(MAX_COMMENTS_PER_ARTIFACT).toBe(2000);
  await create(a.id, a.grant());

  for (const body of [feedback(a.id), reply(a.id, id)]) {
    const res = await send("POST", a.grant(), body);
    expect(res.status).toBe(409);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(await res.json()).toEqual({ error: expect.stringContaining("2000 comments") });
  }
  expect((await send("POST", a.grant(1, false), feedback(a.id))).status).toBe(403);
  expect(await rows()).toHaveLength(1001);

  await list(a.id, a.grant());
  for (const status of ["resolved", "open"]) {
    expect((await send("PATCH", a.grant(), { id, projectName: a.id, status })).status).toBe(200);
  }
  await create(b.id, b.grant());
});

test("replies count towards the limit of 2000", async () => {
  const { db, artifact, send, create } = await setup();
  const a = await artifact();
  const { id } = await create(a.id, a.grant());
  await db.sitepingComment.createMany({
    data: Array.from({ length: MAX_COMMENTS_PER_ARTIFACT - 2 }, (_, i) => ({
      feedbackId: id,
      body: "b",
      authorName: "a",
      authorEmail: PLACEHOLDER_EMAIL,
      authorRole: "team",
      clientId: `reply-${i}`,
    })),
  });
  expect((await send("POST", a.grant(), reply(a.id, id))).status).toBe(201);
  expect((await send("POST", a.grant(), reply(a.id, id))).status).toBe(409);
});
