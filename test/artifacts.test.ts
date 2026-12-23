import { createHash, randomBytes } from "node:crypto";
import { statfs } from "node:fs/promises";
import { PrismaStore } from "@siteping/adapter-prisma";
import { beforeEach, expect, test, vi } from "vitest";
import { Artifacts, CHUNK_BYTES, NotFound, Outdated, type StoredFile } from "../src/artifacts.ts";
import { type Db, DiskAlmostFull } from "../src/db.ts";
import { slugHash } from "../src/tokens.ts";
import { testDb } from "./helpers.ts";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, statfs: vi.fn(real.statfs) };
});

let db: Db;
let a: Artifacts;

beforeEach(async () => {
  db = await testDb();
  a = new Artifacts(db);
});

const html = (content: string | Uint8Array, path = "index.html"): StoredFile => ({
  path,
  contentType: "text/html",
  data: typeof content === "string" ? new TextEncoder().encode(content) : content,
});

async function collect(content: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const part of content) parts.push(part);
  return parts;
}

async function chunks(id: string, version: number, range: [number?, number?] = [], path = "index.html") {
  const file = await a.file(id, version, path);
  if (!file) throw new Error("file missing");
  return collect(a.read(file, ...range));
}

async function addFeedback(projectName: string, clientId: string, status?: "in_progress" | "resolved") {
  const store = new PrismaStore(db);
  const feedback = await store.createFeedback({
    projectName,
    clientId,
    type: "bug",
    message: "Looks off",
    status: "open",
    url: "https://x.test/",
    viewport: "1280x720",
    userAgent: "test",
    authorName: "Ann",
    authorEmail: "ann@x.test",
    annotations: [],
  });
  await store.addComment?.(feedback.id, {
    clientId: `${clientId}-reply`,
    body: "Agreed",
    authorName: "Bob",
    authorEmail: "bob@x.test",
    authorRole: "client",
  });
  if (status === "resolved") await store.updateFeedback(feedback.id, { status, resolvedAt: new Date() });
  if (status === "in_progress") await store.updateFeedback(feedback.id, { status, resolvedAt: null });
}

test("create returns a slug with 128 bits or more", async () => {
  const one = await a.create("One", [html("1")]);
  const two = await a.create("Two", [html("2")]);
  expect(one).toMatchObject({ version: 1, slug: expect.stringMatching(/^[A-Za-z0-9_-]{22,}$/) });
  expect(two.slug).not.toBe(one.slug);
});

test("publish adds version 2 and get lists both", async () => {
  const { id, slug } = await a.create("One", [html("1")]);
  expect(await a.publish(slug, [html("2")], { base: 1, force: false })).toEqual({ version: 2 });
  expect(await a.get(slug)).toEqual({
    id,
    slug,
    title: "One",
    latest: 2,
    openComments: 0,
    expireAfterDays: null,
    lastActivityAt: expect.any(Date),
    createdAt: expect.any(Date),
    versions: [
      { number: 1, createdAt: expect.any(Date) },
      { number: 2, createdAt: expect.any(Date) },
    ],
  });
  expect(Buffer.concat(await chunks(id, 1)).toString()).toBe("1");
  expect(Buffer.concat(await chunks(id, 2)).toString()).toBe("2");
});

test("publish with an old base throws Outdated with latest", async () => {
  const { slug } = await a.create("One", [html("1")]);
  await a.publish(slug, [html("2")], { base: 1, force: false });
  const publish = a.publish(slug, [html("3")], { base: 1, force: false });
  await expect(publish).rejects.toBeInstanceOf(Outdated);
  await expect(publish).rejects.toMatchObject({ latest: 2 });
});

test("force publishes over a newer version", async () => {
  const { slug } = await a.create("One", [html("1")]);
  await a.publish(slug, [html("2")], { base: 1, force: false });
  expect(await a.publish(slug, [html("3")], { base: 1, force: true })).toEqual({ version: 3 });
});

test.each([
  ["one instance", () => a],
  ["two instances", () => new Artifacts(db)],
])("two simultaneous publishes from one base in %s: one wins", async (_, other) => {
  const { slug } = await a.create("One", [html("1")]);
  const r = await Promise.allSettled([
    a.publish(slug, [html("2")], { base: 1, force: false }),
    other().publish(slug, [html("3")], { base: 1, force: false }),
  ]);
  expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const reason = r.find((x) => x.status === "rejected")?.reason;
  expect(reason).toBeInstanceOf(Outdated);
  expect(reason.latest).toBe(2);
});

test("identical content is stored once across versions", async () => {
  const { id, slug } = await a.create("One", [html("same"), html("same", "copy.html")]);
  await a.publish(slug, [html("same")], { base: 1, force: false });
  expect(await db.blob.count()).toBe(1);
  expect(await db.blobChunk.count()).toBe(1);
  expect(Buffer.concat(await chunks(id, 2)).toString()).toBe("same");
});

test("delete keeps blobs another artifact uses", async () => {
  const one = await a.create("One", [html("shared"), html("own", "own.html")]);
  const two = await a.create("Two", [html("shared")]);
  await a.delete(one.slug);
  expect(await db.blob.count()).toBe(1);
  expect(await db.blobChunk.count()).toBe(1);
  expect(Buffer.concat(await chunks(two.id, 1)).toString()).toBe("shared");
});

test("a publish that reuses content during a delete keeps that content", async () => {
  const one = await a.create("One", [html("shared")]);
  const two = await a.create("Two", [html("2")]);
  await Promise.all([a.delete(one.slug), a.publish(two.slug, [html("shared")], { base: 1, force: false })]);
  expect(Buffer.concat(await chunks(two.id, 2)).toString()).toBe("shared");
});

test("delete removes comments, versions and unused blobs", async () => {
  const one = await a.create("One", [html("1")]);
  const two = await a.create("Two", [html("2")]);
  await a.publish(one.slug, [html("3")], { base: 1, force: false });
  await addFeedback(one.id, "one");
  await addFeedback(two.id, "two");
  await a.delete(one.slug);
  expect((await a.list()).map((x) => x.id)).toEqual([two.id]);
  expect(await db.version.count()).toBe(1);
  expect(await db.versionFile.count()).toBe(1);
  expect(await db.blob.count()).toBe(1);
  expect(await db.blobChunk.count()).toBe(1);
  expect(await db.sitepingFeedback.findMany({ select: { projectName: true } })).toEqual([
    { projectName: two.id },
  ]);
  expect(await db.sitepingComment.count()).toBe(1);
});

test("a repeated delete removes content that a crash left behind", async () => {
  const { slug } = await a.create("One", [html("1")]);
  await db.artifact.deleteMany();
  await expect(a.delete(slug)).rejects.toBeInstanceOf(NotFound);
  expect(await db.blob.count()).toBe(0);
  expect(await db.blobChunk.count()).toBe(0);
});

test("replaceSlug: old slug throws NotFound, versions stay", async () => {
  const { id, slug } = await a.create("One", [html("1")]);
  const next = await a.replaceSlug(slug);
  expect(next).toMatch(/^[A-Za-z0-9_-]{22,}$/);
  await expect(a.get(slug)).rejects.toBeInstanceOf(NotFound);
  expect(await a.get(next)).toMatchObject({ id, versions: [{ number: 1 }] });
  expect(await a.isCurrent({ artifactId: id, slugHash: slugHash(slug) })).toBe(false);
  expect(await a.isCurrent({ artifactId: id, slugHash: slugHash(next) })).toBe(true);
  expect(await a.isCurrent({ artifactId: "gone", slugHash: slugHash(next) })).toBe(false);
});

test("unknown slugs throw NotFound", async () => {
  for (const call of [
    a.get("nope"),
    a.publish("nope", [html("1")], { base: 1, force: true }),
    a.update("nope", { title: "x" }),
    a.update("nope", {}),
    a.replaceSlug("nope"),
    a.delete("nope"),
  ]) {
    await expect(call).rejects.toBeInstanceOf(NotFound);
  }
});

test("update changes only the given fields", async () => {
  const { slug } = await a.create("One", [html("1")]);
  await a.update(slug, { expireAfterDays: 0 });
  await a.update(slug, { title: "Renamed" });
  await a.update(slug, {});
  expect(await a.get(slug)).toMatchObject({ title: "Renamed", expireAfterDays: 0 });
  await a.update(slug, { expireAfterDays: null });
  expect(await a.get(slug)).toMatchObject({ title: "Renamed", expireAfterDays: null });
});

test("list counts open and in_progress comments only", async () => {
  const one = await a.create("One", [html("1")]);
  const two = await a.create("Two", [html("2")]);
  await a.publish(one.slug, [html("3")], { base: 1, force: false });
  await addFeedback(one.id, "open");
  await addFeedback(one.id, "progress", "in_progress");
  await addFeedback(one.id, "resolved", "resolved");
  const list = await a.list();
  expect(list).toHaveLength(2);
  expect(list).toContainEqual(expect.objectContaining({ id: one.id, latest: 2, openComments: 2 }));
  expect(list).toContainEqual(expect.objectContaining({ id: two.id, latest: 1, openComments: 0 }));
  expect(await a.get(one.slug)).toMatchObject({ openComments: 2 });
});

test("touch moves lastActivityAt forwards only", async () => {
  const { id, slug } = await a.create("One", [html("1")]);
  const later = new Date(Date.now() + 60_000);
  await a.touch(id, later);
  await a.touch(id);
  expect((await a.get(slug)).lastActivityAt).toEqual(later);
});

test("publish counts as activity", async () => {
  const { slug } = await a.create("One", [html("1")]);
  await db.artifact.updateMany({ data: { lastActivityAt: new Date(0) } });
  await a.publish(slug, [html("2")], { base: 1, force: false });
  expect((await a.get(slug)).lastActivityAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
});

test("a publish that fails leaves no version behind", async () => {
  const { slug } = await a.create("One", [html("1")]);
  await db.$executeRawUnsafe(
    `CREATE TRIGGER fail BEFORE UPDATE ON "Artifact" BEGIN SELECT RAISE(ABORT, 'no update'); END`,
  );
  await expect(a.publish(slug, [html("2")], { base: 1, force: false })).rejects.toThrow();
  expect((await a.get(slug)).latest).toBe(1);
});

const stored = async () => [await db.blob.count(), await db.blobChunk.count()];
const bigAndSmall = [html("small", "a.html"), html(new Uint8Array(4 * CHUNK_BYTES))];

test.each([
  ["a chunk", `BEFORE INSERT ON BlobChunk WHEN new."index" = 2`],
  ["the version", "BEFORE INSERT ON Version"],
])("a failure while storing %s leaves none of the upload's content behind", async (_, when) => {
  const { slug } = await a.create("Kept", [html("kept")]);
  await db.$executeRawUnsafe(`CREATE TRIGGER fail ${when} BEGIN SELECT RAISE(ABORT, 'no room'); END`);

  await expect(a.create("New", bigAndSmall)).rejects.toThrow();
  await expect(a.publish(slug, bigAndSmall, { base: 1, force: false })).rejects.toThrow();

  expect(await stored()).toEqual([1, 1]);
});

test("a full disk leaves none of the upload behind", async () => {
  await a.create("Kept", [html("kept")]);
  const [{ page_count }] = await db.$queryRawUnsafe<[{ page_count: bigint }]>("PRAGMA page_count");
  // Room for one chunk of the four.
  await db.$queryRawUnsafe(`PRAGMA max_page_count = ${Number(page_count) + 100}`);

  await expect(a.create("Big", [html(new Uint8Array(4 * CHUNK_BYTES))])).rejects.toThrow(/full/);

  expect(await stored()).toEqual([1, 1]);
});

test("a cleanup that fails too is logged and the upload's own error stays", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await db.$executeRawUnsafe(
    "CREATE TRIGGER keep BEFORE DELETE ON Blob BEGIN SELECT RAISE(ABORT, 'no'); END",
  );
  const [{ page_count }] = await db.$queryRawUnsafe<[{ page_count: bigint }]>("PRAGMA page_count");
  await db.$queryRawUnsafe(`PRAGMA max_page_count = ${Number(page_count) + 100}`);

  await expect(a.create("Big", [html(new Uint8Array(4 * CHUNK_BYTES))])).rejects.toThrow(/full/);

  expect(errors.mock.calls).toEqual([["Could not remove the content of a failed upload", expect.anything()]]);
  errors.mockRestore();
});

test("file and files describe the content", async () => {
  const { id } = await a.create("One", [html("hello"), html("b", "assets/b.html")]);
  const index = {
    path: "index.html",
    contentType: "text/html",
    hash: createHash("sha256").update("hello").digest("hex"),
    size: 5,
  };
  expect(await a.file(id, 1, "index.html")).toEqual(index);
  expect(await a.files(id, 1)).toEqual([expect.objectContaining({ path: "assets/b.html", size: 1 }), index]);
});

test("file returns null for an unknown path", async () => {
  const { id } = await a.create("One", [html("1")]);
  expect(await a.file(id, 1, "nope.html")).toBeNull();
  expect(await a.file(id, 2, "index.html")).toBeNull();
});

test("a 1 MB file reads back identical, in chunks of 256 KB or less", async () => {
  const data = randomBytes(1024 * 1024 + 7);
  const { id } = await a.create("Big", [html(data)]);
  const parts = await chunks(id, 1);
  expect(Math.max(...parts.map((p) => p.length))).toBeLessThanOrEqual(CHUNK_BYTES);
  expect(Buffer.concat(parts).equals(data)).toBe(true);
});

test("other requests get a turn between chunks", async () => {
  // Counts event loop turns, not timer ticks: a fast read ends before many milliseconds pass.
  let turns = 0;
  let running = true;
  const tick = () => {
    turns++;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  try {
    const { id } = await a.create("Big", [html(randomBytes(8 * CHUNK_BYTES))]);
    expect(turns).toBeGreaterThanOrEqual(8);
    turns = 0;
    await chunks(id, 1);
    expect(turns).toBeGreaterThanOrEqual(8);
  } finally {
    running = false;
  }
});

test("every byte value survives a round trip, stored as base64 text", async () => {
  // A view into a larger buffer, as uploads hand them over.
  const padded = Uint8Array.from({ length: CHUNK_BYTES + 700 }, (_, i) => i % 256);
  const data = padded.subarray(3);
  const { id } = await a.create("Bytes", [html(data)]);
  expect(Buffer.concat(await chunks(id, 1)).equals(data)).toBe(true);

  const rows = await db.blobChunk.findMany({ orderBy: { index: "asc" } });
  expect(rows.map((row) => row.data)).toEqual(
    [data.subarray(0, CHUNK_BYTES), data.subarray(CHUNK_BYTES)].map((part) =>
      Buffer.from(part).toString("base64"),
    ),
  );
  const hash = createHash("sha256").update(data).digest("hex");
  expect(await a.file(id, 1, "index.html")).toMatchObject({ hash, size: data.length });
});

test("read returns exactly the requested range", async () => {
  const data = randomBytes(3 * CHUNK_BYTES);
  const { id } = await a.create("Big", [html(data)]);
  for (const [start, end] of [
    [262143, 262144],
    [0, 0],
    [CHUNK_BYTES, 2 * CHUNK_BYTES - 1],
    [10, 2 * CHUNK_BYTES + 5],
    [data.length - 1, data.length + 100],
  ] as const) {
    const part = Buffer.concat(await chunks(id, 1, [start, end]));
    expect(part.equals(data.subarray(start, end + 1)), `${start}-${end}`).toBe(true);
  }
});

test("read fails instead of truncating when content disappears", async () => {
  const { id, slug } = await a.create("One", [html("1")]);
  const file = await a.file(id, 1, "index.html");
  await a.delete(slug);
  if (!file) throw new Error("file missing");
  await expect(collect(a.read(file))).rejects.toThrow("missing");
});

test("read fails instead of serving a short file when a chunk is damaged", async () => {
  const { id } = await a.create("One", [html(randomBytes(CHUNK_BYTES + 10))]);
  const [first] = await db.blobChunk.findMany({ orderBy: { index: "asc" } });
  await db.blobChunk.updateMany({ where: { index: 0 }, data: { data: first.data.slice(0, -8) } });
  await expect(chunks(id, 1)).rejects.toThrow("damaged chunk 0");
});

test("an empty file is stored and read", async () => {
  const { id } = await a.create("Empty", [html("")]);
  expect(await a.file(id, 1, "index.html")).toMatchObject({ size: 0 });
  expect(await chunks(id, 1)).toEqual([]);
});

test.each([
  ["with its row", true],
  ["without one, as the previous release leaves it", false],
])("content of an interrupted upload %s is replaced, not used", async (_, row) => {
  const hash = createHash("sha256").update("good").digest("hex");
  await db.blobChunk.createMany({
    data: [0, 1].map((index) => ({ hash, index, data: Buffer.from("stale").toString("base64") })),
  });
  if (row) await db.blob.create({ data: { hash, size: 4, complete: false } });
  const { id } = await a.create("One", [html("good")]);
  expect(Buffer.concat(await chunks(id, 1)).toString()).toBe("good");
  expect(await db.blobChunk.count()).toBe(1);
});

test("a file whose content is incomplete is an error, never served", async () => {
  const { id } = await a.create("One", [html("1")]);
  await db.blob.updateMany({ data: { complete: false } });
  await expect(a.file(id, 1, "index.html")).rejects.toThrow("incomplete");
  await expect(a.files(id, 1)).rejects.toThrow("incomplete");
});

test("publishing the same content again repairs a file whose content is incomplete", async () => {
  const { id, slug } = await a.create("One", [html("1")]);
  await db.blob.updateMany({ data: { complete: false } });
  await db.blobChunk.deleteMany();
  await a.publish(slug, [html("1")], { base: 1, force: false });
  for (const version of [1, 2]) expect(Buffer.concat(await chunks(id, version)).toString()).toBe("1");
});

test("content is marked complete only after its last chunk", async () => {
  await db.$executeRawUnsafe(
    `CREATE TRIGGER early BEFORE INSERT ON BlobChunk WHEN (SELECT complete FROM Blob WHERE hash = new.hash) IS NOT 0
    BEGIN SELECT RAISE(ABORT, 'no incomplete row'); END`,
  );
  const { id } = await a.create("Big", [html(new Uint8Array(3 * CHUNK_BYTES))]);
  expect(await db.blob.findMany({ select: { complete: true } })).toEqual([{ complete: true }]);
  expect(await chunks(id, 1)).toHaveLength(3);
});

test("an upload that does not fit is refused before anything is stored", async () => {
  const { slug } = await a.create("Kept", [html("kept")]);
  const chunks = vi.spyOn(db.blobChunk, "createMany");
  for (const upload of [
    () => a.create("New", bigAndSmall),
    () => a.publish(slug, bigAndSmall, { base: 1, force: false }),
  ]) {
    // Room for the reserve and one of the two files.
    vi.mocked(statfs).mockResolvedValueOnce({ bsize: 1, blocks: 1e9, bavail: 105e6 + 1e6 } as never);
    await expect(upload()).rejects.toBeInstanceOf(DiskAlmostFull);
  }
  expect(chunks).not.toHaveBeenCalled();
  expect(await stored()).toEqual([1, 1]);
});
