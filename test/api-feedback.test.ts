import { readFileSync } from "node:fs";
import { PrismaStore } from "@siteping/adapter-prisma";
import { expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts, type StoredFile } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { GRANT_HEADER, MAX_COMMENT, PLACEHOLDER_EMAIL } from "../src/shared.ts";
import { signGrant } from "../src/tokens.ts";
import { testDb } from "./helpers.ts";

const TOKEN = "t".repeat(32);
const SECRET = "s".repeat(32);
const BASE = "https://review.example.org";
const FILES: StoredFile[] = [{ path: "index.html", contentType: "text/html", data: Buffer.from("<p>x</p>") }];
const PAST = new Date("2020-01-01T00:00:00Z");

type Reply = { id: string; author: string; team: boolean; message: string; createdAt: string };
type Item = { id: string; status: string; version: number; message: string; replies: Reply[] };
type Page = { items: Item[]; total: number; nextPage: number | null };

async function setup() {
  const config = loadConfig({
    PUBLIC_URL: BASE,
    PUBLISH_TOKEN: TOKEN,
    SECRET,
    REVIEW_PASSWORD: "open sesame",
  });
  const db = await testDb();
  const artifacts = new Artifacts(db);
  const app = createApp({ config, artifacts, comments: new PrismaStore(db) });

  const call = (method: string, path: string, body?: unknown, token = TOKEN) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
    });

  const artifact = async () => {
    const { id, slug } = await artifacts.create("T", FILES);
    const review = async (version: number, body: object) => {
      const res = await app.request("/api/siteping", {
        method: "POST",
        headers: {
          origin: "null",
          "content-type": "application/json",
          [GRANT_HEADER]: signGrant(SECRET, { artifactId: id, slug, version, write: true }),
        },
        body: JSON.stringify({
          projectName: id,
          clientId: crypto.randomUUID(),
          authorName: "Dana",
          authorEmail: PLACEHOLDER_EMAIL,
          ...body,
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string };
    };
    const comment = (extra: object = {}, version = 1) =>
      review(version, {
        type: "change",
        message: "Price looks off",
        url: "/pricing.html#/yearly",
        viewport: "1280x760",
        userAgent: "SecretAgent/1.0",
        annotations: [
          {
            anchor: {
              cssSelector: "section > div",
              xpath: "/html/body/section[1]/div[1]",
              textSnippet: "49 EUR per seat",
              textPrefix: "",
              textSuffix: "",
              fingerprint: "2:0:0",
              neighborText: "",
              elementTag: "DIV",
              anchorKey: "pricing",
            },
            rect: { xPct: 0, yPct: 0, wPct: 1, hPct: 1 },
            scrollX: 0,
            scrollY: 0,
            viewportW: 1280,
            viewportH: 760,
            devicePixelRatio: 1,
          },
        ],
        ...extra,
      });
    const reply = (feedbackId: string, body: string) => review(1, { feedbackId, body, authorRole: "client" });
    const list = async (query = "") => {
      const res = await call("GET", `/api/artifacts/${slug}/feedback${query}`);
      expect(res.status).toBe(200);
      return (await res.json()) as Page;
    };
    return { id, slug, comment, reply, list };
  };

  const activity = async (id: string) =>
    (await db.artifact.findUniqueOrThrow({ where: { id } })).lastActivityAt.getTime();
  const rest = (id: string) => db.artifact.update({ where: { id }, data: { lastActivityAt: PAST } });

  return { app, db, artifacts, call, artifact, activity, rest };
}

test("lists open comments with version, page, element and replies", async () => {
  const { artifacts, call, artifact } = await setup();
  const a = await artifact();
  const other = await artifact();
  await other.comment({ message: "Elsewhere" });
  await artifacts.publish(a.slug, FILES, { base: 1, force: false });
  const { id } = await a.comment({}, 2);
  await a.reply(id, "Still there");
  expect((await call("POST", `/api/feedback/${id}/replies`, { message: "Looking" })).status).toBe(201);

  expect(await a.list()).toEqual({
    items: [
      {
        id,
        status: "open",
        type: "change",
        version: 2,
        page: "/pricing.html#/yearly",
        author: "Dana",
        message: "Price looks off",
        element: { selector: "section > div", tag: "DIV", text: "49 EUR per seat", anchor: "pricing" },
        replies: [
          expect.objectContaining({ author: "Dana", team: false, message: "Still there" }),
          expect.objectContaining({ author: "Team", team: true, message: "Looking" }),
        ],
        createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      },
    ],
    total: 1,
    nextPage: null,
  });
});

test("a comment of an older version comes without the [v1] the reviewers see", async () => {
  const { artifacts, artifact } = await setup();
  const a = await artifact();
  await a.comment();
  await artifacts.publish(a.slug, FILES, { base: 1, force: false });
  expect((await a.list()).items).toMatchObject([{ version: 1, message: "Price looks off" }]);
});

test("a comment without an element or anchor", async () => {
  const { db, artifact } = await setup();
  const a = await artifact();
  await a.comment({ annotations: [] });
  await a.comment();
  await db.sitepingAnnotation.updateMany({ data: { anchorKey: null } });
  expect((await a.list()).items).toMatchObject([{ element: null }, { element: { anchor: null } }]);
});

test("status=closed and status=all; anything else: 400", async () => {
  const { call, artifact } = await setup();
  const a = await artifact();
  const ids: Record<string, string> = {};
  for (const status of ["open", "in_progress", "resolved", "wont_fix"]) {
    ids[status] = (await a.comment({ message: status })).id;
    await call("PATCH", `/api/feedback/${ids[status]}`, { status });
  }
  const messages = async (query: string) => (await a.list(query)).items.map((item) => item.message);
  expect(await messages("")).toEqual(["open", "in_progress"]);
  expect(await messages("?status=open")).toEqual(["open", "in_progress"]);
  expect(await messages("?status=closed")).toEqual(["resolved", "wont_fix"]);
  expect(await messages("?status=all")).toEqual(["open", "in_progress", "resolved", "wont_fix"]);
  for (const status of ["", "resolved", "constructor"]) {
    const res = await call("GET", `/api/artifacts/${a.slug}/feedback?status=${status}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.stringContaining("status") });
  }
});

test("101 comments: oldest first over all pages, nextPage 2, then null", async () => {
  const { db, call, artifact } = await setup();
  const a = await artifact();
  await db.sitepingFeedback.createMany({
    data: Array.from({ length: 101 }, (_, n) => ({
      projectName: a.id,
      type: "change",
      message: `${n}`,
      url: "/index.html",
      urlPattern: "v1",
      viewport: "1x1",
      userAgent: "",
      authorName: "Dana",
      authorEmail: PLACEHOLDER_EMAIL,
      clientId: `c${n}`,
      createdAt: new Date(PAST.getTime() + n * 1000),
    })),
  });
  const first = await a.list();
  const second = await a.list("?page=2");
  expect([first.total, first.nextPage, second.total, second.nextPage]).toEqual([101, 2, 101, null]);
  expect([...first.items, ...second.items].map((item) => item.message)).toEqual(
    Array.from({ length: 101 }, (_, n) => `${n}`),
  );
  expect(await a.list("?page=9999999")).toEqual({ items: [], total: 101, nextPage: null });
  for (const page of ["0", "-1", "1.5", "x", "", "1e3", "10000000", "9".repeat(30)]) {
    expect((await call("GET", `/api/artifacts/${a.slug}/feedback?page=${page}`)).status).toBe(400);
  }
});

test("no email, fingerprint, clientId or user agent in the output", async () => {
  const { db, call, artifact } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  const replied = await call("POST", `/api/feedback/${id}/replies`, { message: "Done" });
  await db.sitepingFeedback.updateMany({ data: { userAgent: "SecretAgent/1.0" } });
  const patched = await call("PATCH", `/api/feedback/${id}`, { status: "open" });
  const listed = await call("GET", `/api/artifacts/${a.slug}/feedback`);
  for (const res of [replied, patched, listed]) {
    expect(res.ok).toBe(true);
    expect(await res.text()).not.toMatch(/email|@|fingerprint|2:0:0|clientId|agent/i);
  }
});

test("every feedback route needs the token", async () => {
  const { call, artifact } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  for (const [method, path, body] of [
    ["GET", `/api/artifacts/${a.slug}/feedback`],
    ["POST", `/api/feedback/${id}/replies`, { message: "x" }],
    ["PATCH", `/api/feedback/${id}`, { status: "resolved" }],
    ["DELETE", `/api/feedback/${id}/replies/x`],
    ["DELETE", `/api/feedback/${id}`],
  ] as const) {
    expect((await call(method, path, body, "wrong")).status).toBe(401);
  }
  expect((await a.list()).items).toMatchObject([{ status: "open", replies: [] }]);
});

test("POST replies { author, message } stores a team reply and updates activity", async () => {
  const { call, artifact, activity, rest } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  await rest(a.id);

  const message = 'It\'s "49" now.\r\n`$(id)`\u0000\tDone ';
  const res = await call("POST", `/api/feedback/${id}/replies`, { author: " Al\u0007ex ", message });
  expect(res.status).toBe(201);
  const reply = await res.json();
  expect(reply).toEqual({
    id: expect.any(String),
    author: "Alex",
    team: true,
    message: 'It\'s "49" now.\n`$(id)`\tDone',
    createdAt: expect.any(String),
  });
  expect((await a.list()).items[0].replies).toEqual([reply]);
  expect(await activity(a.id)).toBeGreaterThan(PAST.getTime());

  for (const author of [undefined, "", " \u0000 "]) {
    const unnamed = await call("POST", `/api/feedback/${id}/replies`, { author, message: "x" });
    expect(await unnamed.json()).toMatchObject({ author: "Team" });
  }
});

test("a reply the agent sends does not use up the reviewers' limit", async () => {
  const { db, call, artifact } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  const row = { feedbackId: id, body: "x", authorName: "Dana", authorEmail: PLACEHOLDER_EMAIL };
  await db.sitepingComment.createMany({
    data: Array.from({ length: 999 }, (_, n) => ({ ...row, clientId: `r${n}`, authorRole: "team" })),
  });
  expect((await call("POST", `/api/feedback/${id}/replies`, { message: "x" })).status).toBe(201);
  await a.comment();
});

test("empty message: 400", async () => {
  const { call, artifact } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  const long = "x".repeat(MAX_COMMENT);
  for (const body of [
    {},
    [],
    "{",
    "null",
    { message: "" },
    { message: " \n\u0000" },
    { message: 1 },
    { message: `${long}x` },
    { message: "x", author: null },
    { message: "x", author: "a".repeat(81) },
    { message: "x", status: "resolved" },
  ]) {
    const res = await call("POST", `/api/feedback/${id}/replies`, body);
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(await res.json()).toEqual({ error: expect.stringContaining("message") });
  }
  expect((await a.list()).items[0].replies).toEqual([]);
  const fits = { message: ` ${long}\n`, author: "a".repeat(80) };
  expect((await call("POST", `/api/feedback/${id}/replies`, fits)).status).toBe(201);
  const large = await call("POST", `/api/feedback/${id}/replies`, { message: "x".repeat(65 * 1024) });
  expect(large.status).toBe(413);
});

test("PATCH { status: 'resolved' } sets it; reopening clears resolvedAt; unknown status: 400", async () => {
  const { db, call, artifact, activity, rest } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  await rest(a.id);
  const resolvedAt = async () =>
    (await db.sitepingFeedback.findUniqueOrThrow({ where: { id } })).resolvedAt?.getTime() ?? null;

  for (const status of ["resolved", "wont_fix"]) {
    const closed = await call("PATCH", `/api/feedback/${id}`, { status });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ id, status, version: 1, element: { anchor: "pricing" } });
    expect(await resolvedAt()).toBeGreaterThan(Date.now() - 60_000);

    expect((await call("PATCH", `/api/feedback/${id}`, { status: "in_progress" })).status).toBe(200);
    expect(await resolvedAt()).toBeNull();
  }
  expect(await activity(a.id)).toBe(PAST.getTime());

  for (const body of [{ status: "done" }, { status: null }, {}, { status: "open", message: "x" }, "{"]) {
    const res = await call("PATCH", `/api/feedback/${id}`, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.stringContaining("wont_fix") });
  }
  expect((await a.list()).items).toMatchObject([{ status: "in_progress" }]);
});

test("DELETE a reply, then the comment: 204 each; unknown ids: 404", async () => {
  const { db, call, artifact } = await setup();
  const a = await artifact();
  const { id } = await a.comment();
  const other = await a.comment();
  const add = async () =>
    (await (await call("POST", `/api/feedback/${id}/replies`, { message: "x" })).json()) as Reply;
  const reply = await add();
  const kept = await add();

  expect((await call("DELETE", `/api/feedback/${other.id}/replies/${reply.id}`)).status).toBe(404);
  expect((await call("DELETE", `/api/feedback/${id}/replies/${reply.id}`)).status).toBe(204);
  expect((await a.list()).items[0].replies.map((r) => r.id)).toEqual([kept.id]);
  expect((await call("DELETE", `/api/feedback/${id}`)).status).toBe(204);
  expect((await a.list()).items.map((item) => item.id)).toEqual([other.id]);
  expect(await db.sitepingComment.count()).toBe(0);

  for (const [method, path, body] of [
    ["GET", "/api/artifacts/unknown/feedback"],
    ["POST", `/api/feedback/${id}/replies`, { message: "x" }],
    ["PATCH", `/api/feedback/${id}`, { status: "resolved" }],
    ["DELETE", `/api/feedback/${id}`],
    ["DELETE", `/api/feedback/${id}/replies/${kept.id}`],
  ] as const) {
    const res = await call(method, path, body);
    expect(res.status, `${method} ${path}`).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  }
});

test("GET /skill.md: no token needed, text/markdown, contains publicUrl and no secrets", async () => {
  const { app } = await setup();
  const res = await app.request("/skill.md");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  const skill = await res.text();
  expect(skill).toMatch(/^---\nname: artifact-feedback\ndescription: .+\n---\n/);
  expect(skill).toContain(BASE);
  expect(skill).not.toContain("example.com");
  for (const secret of [TOKEN, SECRET, "open sesame"]) expect(skill).not.toContain(secret);
});

test("the skill has a command for every agent route, and no other", async () => {
  const { app } = await setup();
  const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8");
  const commands = [...skill.matchAll(/^```bash\n(.*?)^```/gms)]
    .flatMap(([, block]) => block.replaceAll("\\\n", " ").split("\n"))
    .filter((line) => line.includes("$ARTIFACTS_URL/"))
    .map((line) => {
      const method = /-X ([A-Z]+)/.exec(line)?.[1] ?? (line.includes("--data-binary") ? "POST" : "GET");
      const path = /\$ARTIFACTS_URL(\/[^"?]+)/.exec(line)?.[1] ?? "";
      return `${method} ${path.replace(/\$\w+/g, ":x")}`;
    });
  const routes = app.routes
    .filter(({ method, path }) => method !== "ALL" && /^\/api\/(?!siteping)/.test(path))
    .map(({ method, path }) => `${method} ${path.replace(/:\w+/g, ":x")}`);
  expect([...new Set(commands)].sort()).toEqual([...new Set(routes)].sort());
});
