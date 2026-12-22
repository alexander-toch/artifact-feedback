import { setImmediate } from "node:timers/promises";
import { PrismaStore } from "@siteping/adapter-prisma";
import { beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";
import { Artifacts, CHUNK_BYTES, type StoredFile } from "../src/artifacts.ts";
import type { Db } from "../src/db.ts";
import { deleteExpired, expiresAt, startExpiry } from "../src/expiry.ts";
import { testDb } from "./helpers.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date("2026-06-15T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let db: Db;
let a: Artifacts;
let log: MockInstance<typeof console.log>;
let errors: MockInstance<typeof console.error>;

beforeEach(async () => {
  db = await testDb();
  a = new Artifacts(db);
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  return () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  };
});

const html = (content: string | Uint8Array): StoredFile => ({
  path: "index.html",
  contentType: "text/html",
  data: typeof content === "string" ? new TextEncoder().encode(content) : content,
});

async function artifact(idle: number, expireAfterDays: number | null = null, title = `Idle ${idle}`) {
  const { id, slug } = await a.create(title, [html(`${title} ${expireAfterDays}`)]);
  await db.artifact.update({ where: { id }, data: { expireAfterDays, lastActivityAt: ago(idle) } });
  return { id, slug };
}

async function comment(projectName: string, at = ago(40), repliedAt = at) {
  const store = new PrismaStore(db);
  const feedback = await store.createFeedback({
    projectName,
    clientId: `c-${projectName}`,
    type: "bug",
    message: "Looks off",
    status: "open",
    url: "/index.html",
    viewport: "1280x720",
    userAgent: "",
    authorName: "Ann",
    authorEmail: "ann@x.test",
    annotations: [],
  });
  await store.addComment?.(feedback.id, {
    clientId: `r-${projectName}`,
    body: "Agreed",
    authorName: "Bob",
    authorEmail: "bob@x.test",
    authorRole: "client",
  });
  // Stored without the touch that the comment routes run afterwards.
  await db.sitepingFeedback.update({ where: { id: feedback.id }, data: { createdAt: at } });
  await db.sitepingComment.updateMany({ where: { feedbackId: feedback.id }, data: { createdAt: repliedAt } });
}

const slugs = async () => (await a.list()).map((entry) => entry.slug).sort();
const rows = async () => ({
  artifacts: await db.artifact.count(),
  files: await db.versionFile.count(),
  blobs: await db.blob.count(),
  chunks: await db.blobChunk.count(),
  comments: await db.sitepingFeedback.count(),
  replies: await db.sitepingComment.count(),
});

describe("expiresAt", () => {
  const at = (expireAfterDays: number | null, fallback?: number) =>
    expiresAt({ expireAfterDays, lastActivityAt: NOW }, fallback)?.toISOString() ?? null;

  test("null takes the default, 0 means never, a number wins", () => {
    expect(at(null)).toBeNull();
    expect(at(null, 30)).toBe("2026-07-15T12:00:00.000Z");
    expect(at(0, 30)).toBeNull();
    expect(at(7, 30)).toBe("2026-06-22T12:00:00.000Z");
    expect(at(7)).toBe("2026-06-22T12:00:00.000Z");
  });
});

describe("deleteExpired", () => {
  test("no default and no override: nothing is deleted", async () => {
    await artifact(3650);
    expect(await deleteExpired(a, undefined, NOW)).toEqual([]);
    expect(await rows()).toMatchObject({ artifacts: 1, blobs: 1 });
  });

  test("default 30: 31 days inactive is deleted with its comments and content, 29 is kept", async () => {
    const old = await artifact(31);
    const young = await artifact(29);
    await comment(old.id);
    await comment(young.id);

    expect(await deleteExpired(a, 30, NOW)).toEqual([old.slug]);

    expect(await slugs()).toEqual([young.slug]);
    expect(await rows()).toEqual({ artifacts: 1, files: 1, blobs: 1, chunks: 1, comments: 1, replies: 1 });
    expect(log.mock.calls).toEqual([[`Deleted artifact ${old.slug} after 30 days without activity`]]);
  });

  test("content that another artifact also has stays", async () => {
    const old = await a.create("Old", [html("same")]);
    const kept = await a.create("Kept", [html("same")]);
    await db.artifact.update({ where: { id: old.id }, data: { lastActivityAt: ago(31) } });
    await db.artifact.update({ where: { id: kept.id }, data: { lastActivityAt: ago(1) } });

    await deleteExpired(a, 30, NOW);

    expect(await rows()).toMatchObject({ artifacts: 1, blobs: 1, chunks: 1 });
  });

  test("override 0 keeps an artifact despite the default", async () => {
    const { slug } = await artifact(3650, 0);
    expect(await deleteExpired(a, 30, NOW)).toEqual([]);
    expect(await slugs()).toEqual([slug]);
  });

  test("override 7 works without a default, and a longer override beats the default", async () => {
    const due = await artifact(8, 7);
    const early = await artifact(6, 7);
    expect(await deleteExpired(a, undefined, NOW)).toEqual([due.slug]);
    expect(log.mock.calls).toEqual([[`Deleted artifact ${due.slug} after 7 days without activity`]]);

    const long = await artifact(40, 90);
    expect(await deleteExpired(a, 30, NOW)).toEqual([]);
    expect(await slugs()).toEqual([early.slug, long.slug].sort());
  });

  test("a recent comment keeps an old artifact", async () => {
    const { id, slug } = await artifact(31);
    await a.touch(id, ago(1));
    expect(await deleteExpired(a, 30, NOW)).toEqual([]);
    expect(await slugs()).toEqual([slug]);
  });

  test("a comment that arrives after the listing keeps the artifact", async () => {
    const { id, slug } = await artifact(31);
    const list = a.list.bind(a);
    vi.spyOn(a, "list").mockImplementationOnce(async () => {
      const listed = await list();
      await a.touch(id, NOW);
      return listed;
    });

    expect(await deleteExpired(a, 30, NOW)).toEqual([]);
    expect(await slugs()).toEqual([slug]);
  });

  test.each([
    ["comment", ago(29), ago(40)],
    ["reply", ago(40), ago(29)],
  ])("a %s stored before its touch has run keeps the artifact", async (_, commented, replied) => {
    const { id, slug } = await artifact(31);
    await comment(id, commented, replied);

    expect(await deleteExpired(a, 30, NOW)).toEqual([]);
    expect(await slugs()).toEqual([slug]);
    expect(await rows()).toMatchObject({ comments: 1, replies: 1 });
  });

  test("comments of another artifact and ones at the cutoff keep nothing", async () => {
    const old = await artifact(31);
    const other = await artifact(1);
    await comment(old.id, ago(30));
    await comment(other.id, ago(1));

    expect(await deleteExpired(a, 30, NOW)).toEqual([old.slug]);
    expect(await slugs()).toEqual([other.slug]);
  });

  test("a publish that is running when the artifact is due keeps it", async () => {
    const { slug } = await artifact(31);
    const published = a.publish(slug, [html(new Uint8Array(4 * CHUNK_BYTES))], { base: 1, force: false });

    expect(await deleteExpired(a, 30, NOW)).toEqual([]);
    expect(await published).toEqual({ version: 2 });
  });

  test("one failing delete is logged and the rest continue", async () => {
    const stuck = await artifact(40, null, "Stuck");
    await comment(stuck.id);
    const other = await artifact(35);
    await db.$executeRawUnsafe(
      "CREATE TRIGGER stuck BEFORE DELETE ON Artifact WHEN old.title = 'Stuck' BEGIN SELECT RAISE(ABORT, 'no'); END",
    );

    expect(await deleteExpired(a, 30, NOW)).toEqual([other.slug]);

    expect(await slugs()).toEqual([stuck.slug]);
    expect(await rows()).toMatchObject({ comments: 1, replies: 1 });
    expect(errors.mock.calls).toEqual([
      [`Could not delete expired artifact ${stuck.slug}`, expect.anything()],
    ]);
  });

  test("stops between artifacts when told to", async () => {
    await artifact(40);
    await artifact(35);
    const stop = new AbortController();
    log.mockImplementation(() => stop.abort());

    expect(await deleteExpired(a, 30, NOW, stop.signal)).toHaveLength(1);
    expect(await slugs()).toHaveLength(1);
  });
});

describe("sweep", () => {
  const nothing = { content: 0, chunks: 0, comments: 0 };

  test("removes chunks, content and comments that nothing uses, and only those", async () => {
    const { id } = await a.create("Live", [html("live")]);
    await comment(id);
    await comment("gone");
    await db.blob.create({ data: { hash: "unused", size: 1 } });
    await db.blobChunk.create({ data: { hash: "unused", index: 0, data: "YQ==" } });
    await db.blobChunk.create({ data: { hash: "half-uploaded", index: 0, data: "YQ==" } });
    await db.blobChunk.create({ data: { hash: "half-uploaded", index: 1, data: "YQ==" } });

    expect(await a.sweep()).toEqual({ content: 1, chunks: 2, comments: 1 });

    expect(await rows()).toEqual({ artifacts: 1, files: 1, blobs: 1, chunks: 1, comments: 1, replies: 1 });
    expect(await db.sitepingFeedback.findFirst({ select: { projectName: true } })).toEqual({
      projectName: id,
    });
    expect(await a.sweep()).toEqual(nothing);
  });

  test("leaves an upload in progress alone", async () => {
    const data = new Uint8Array(4 * CHUNK_BYTES).fill(7);
    const created = a.create("Big", [html(data)]);
    while ((await db.blobChunk.count()) === 0) await setImmediate();

    expect(await a.sweep()).toEqual(nothing);

    const { id } = await created;
    const file = await a.file(id, 1, "index.html");
    if (!file) throw new Error("file missing");
    const parts = [];
    for await (const part of a.read(file)) parts.push(part);
    expect(Buffer.concat(parts).equals(data)).toBe(true);
  });
});

describe("startExpiry", () => {
  const MINUTE = 60_000;
  const orphan = (hash: string) => db.blobChunk.create({ data: { hash, index: 0, data: "YQ==" } });
  // startExpiry reads the real clock, not NOW.
  const idle = async (days: number, expireAfterDays: number | null = null) => {
    const { id } = await a.create(`Secret ${days}`, [html(`${days} ${expireAfterDays}`)]);
    const lastActivityAt = new Date(Date.now() - days * DAY);
    await db.artifact.update({ where: { id }, data: { lastActivityAt, expireAfterDays } });
  };
  const lines = () => log.mock.calls.map(([line]) => line);
  const fakeTimers = () =>
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });

  test("deletes and sweeps after the delay, not at the start", async () => {
    await idle(31);
    await orphan("left");

    const stop = startExpiry(a, 30, 300);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(await rows()).toMatchObject({ artifacts: 1, chunks: 2 });
    await vi.waitFor(async () => expect(await rows()).toMatchObject({ artifacts: 0, chunks: 0 }), {
      timeout: 3000,
    });
    await stop();

    expect(lines()).toEqual([
      expect.stringMatching(/^Expiry is on \(30 days\)\. 1 artifact is due /),
      expect.stringMatching(/^Deleted artifact /),
      "Removed leftovers: 0 unused files, 1 content chunks, 0 comments",
    ]);
  });

  test("first runs 10 minutes after the start, then every hour", async () => {
    fakeTimers();
    const list = vi.spyOn(a, "list").mockResolvedValue([]);
    const sweep = vi.spyOn(a, "sweep").mockResolvedValue({ content: 0, chunks: 0, comments: 0 });

    const stop = startExpiry(a, 30);
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(2);

    await stop();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(sweep).toHaveBeenCalledTimes(2);
    // Once more at the start, to count what is due.
    expect(list).toHaveBeenCalledTimes(3);
  });

  test("stopping before the first run cancels it", async () => {
    fakeTimers();
    const sweep = vi.spyOn(a, "sweep");
    await startExpiry(a, 30)();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(sweep).not.toHaveBeenCalled();
  });

  test.each([
    [30, [31, 40, 50, 1], "Expiry is on (30 days). 3 artifacts are due and will be deleted in 10 minutes."],
    [30, [31], "Expiry is on (30 days). 1 artifact is due and will be deleted in 10 minutes."],
    [30, [1], "Expiry is on (30 days). No artifacts are due."],
  ])("with %i days and artifacts idle for %j it says so", async (days, idleDays, line) => {
    for (const each of idleDays) await idle(each);
    await startExpiry(a, days)();
    expect(lines()).toEqual([line]);
  });

  test("with expiry off it counts artifacts with their own limit, and else says nothing", async () => {
    await idle(3650);
    await startExpiry(a, undefined)();
    expect(lines()).toEqual([]);

    await idle(8, 7);
    await startExpiry(a, undefined)();
    expect(lines()).toEqual(["1 artifact is due and will be deleted in 10 minutes."]);
  });

  test("goes on after a failed count and a failed run", async () => {
    fakeTimers();
    const list = vi
      .spyOn(a, "list")
      .mockRejectedValueOnce(new Error("locked"))
      .mockRejectedValueOnce(new Error("locked"))
      .mockResolvedValue([]);
    const sweep = vi.spyOn(a, "sweep").mockResolvedValue({ content: 0, chunks: 0, comments: 0 });

    const stop = startExpiry(a, 30);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(errors.mock.calls.map(([line]) => line)).toEqual([
      "Could not count expired artifacts",
      "Expiry run failed",
    ]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(3);
    await stop();
  });

  test("never starts a run while one is running, and stopping waits for it", async () => {
    fakeTimers();
    let finish = () => {};
    const list = vi
      .spyOn(a, "list")
      .mockResolvedValueOnce([])
      .mockImplementation(() => new Promise((resolve) => (finish = () => resolve([]))));
    const sweep = vi.spyOn(a, "sweep");

    const stop = startExpiry(a, 30);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(list).toHaveBeenCalledTimes(2);

    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await setImmediate();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(sweep).not.toHaveBeenCalled();
  });
});
