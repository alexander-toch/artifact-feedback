import { readdirSync, readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { PrismaStore } from "@siteping/adapter-prisma";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { DiskAlmostFull, isDiskFull, requireSpace, unknownMigrations } from "../src/db.ts";
import { testDb } from "./helpers.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs: vi.fn(),
}));

const MB = 1024 * 1024;

test("sets the SQLite pragmas", async () => {
  const db = await testDb();
  expect(await db.$queryRawUnsafe("PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
  expect(await db.$queryRawUnsafe("PRAGMA busy_timeout")).toEqual([{ timeout: 5000n }]);
  expect(await db.$queryRawUnsafe("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1n }]);
});

test("a write survives the rollback of a transaction that was open at the same time", async () => {
  const db = await testDb();
  const failing = db.$transaction(async (tx) => {
    await tx.artifact.create({ data: { slug: "a", title: "A" } });
    await setTimeout(50);
    throw new Error("rolled back");
  });
  const write = setTimeout(20).then(() => db.artifact.create({ data: { slug: "b", title: "B" } }));
  await expect(failing).rejects.toThrow("rolled back");
  await write;
  expect(await db.artifact.findMany({ select: { slug: true } })).toEqual([{ slug: "b" }]);
});

test("stays usable after a failed commit", async () => {
  const db = await testDb();
  const failing = db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("PRAGMA defer_foreign_keys=ON");
    await tx.version.create({ data: { artifactId: "nope", number: 1 } });
  });
  await expect(failing).rejects.toThrow();
  await db.$transaction((tx) => tx.artifact.create({ data: { slug: "a", title: "A" } }));
  expect(await db.version.count()).toBe(0);
  expect(await db.artifact.count()).toBe(1);
});

test("stays usable after SQLite ended a transaction by itself", async () => {
  const db = await testDb();
  const failing = db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("ROLLBACK");
    throw new Error("disk full");
  });
  await expect(failing).rejects.toThrow("disk full");
  expect(await db.artifact.count()).toBe(0);
  await db.$transaction((tx) => tx.artifact.create({ data: { slug: "a", title: "A" } }));
  expect(await db.artifact.count()).toBe(1);
});

test("unknownMigrations names what a newer version has added", async () => {
  const db = await testDb();
  expect(await unknownMigrations(db)).toEqual([]);
  await db.$executeRaw`INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('n', '', '29990101000000_newer')`;
  expect(await unknownMigrations(db)).toEqual(["29990101000000_newer"]);
});

describe("requireSpace", () => {
  const volume = (total: number, free: number) =>
    vi.mocked(statfs).mockResolvedValue({ bsize: 4096, blocks: total / 4096, bavail: free / 4096 } as never);

  beforeEach(() => void vi.mocked(statfs).mockReset());

  test("counts the upload as base64 and keeps 100 MB free", async () => {
    const db = await testDb();
    volume(10_000 * MB, 140 * MB);
    await requireSpace(db, 29 * MB);
    await expect(requireSpace(db, 31 * MB)).rejects.toBeInstanceOf(DiskAlmostFull);
  });

  test("keeps a fifth of a small volume free", async () => {
    const db = await testDb();
    volume(100 * MB, 60 * MB);
    await requireSpace(db, 29 * MB);
    await expect(requireSpace(db, 31 * MB)).rejects.toBeInstanceOf(DiskAlmostFull);
  });

  test("counts the free pages inside the database", async () => {
    const db = await testDb();
    volume(10_000 * MB, 100 * MB);
    await expect(requireSpace(db, 6 * MB)).rejects.toBeInstanceOf(DiskAlmostFull);
    const { id } = await db.artifact.create({ data: { slug: "a", title: "x".repeat(9 * MB) } });
    await db.artifact.delete({ where: { id } });
    await requireSpace(db, 6 * MB);
  });

  test("allows everything where the volume does not tell its size", async () => {
    const db = await testDb();
    volume(0, 0);
    await requireSpace(db, 500 * MB);
  });
});

test("isDiskFull recognizes a refused upload and SQLite's own error, and no other", async () => {
  const db = await testDb();
  const [{ page_count }] = await db.$queryRawUnsafe<[{ page_count: bigint }]>("PRAGMA page_count");
  await db.$queryRawUnsafe(`PRAGMA max_page_count = ${page_count}`);
  const failure = await db.artifact.create({ data: { slug: "a", title: "x".repeat(MB) } }).catch((e) => e);
  expect(isDiskFull(failure)).toBe(true);
  expect(isDiskFull(new DiskAlmostFull())).toBe(true);
  for (const other of [new Error("full"), null, "full"]) expect(isDiskFull(other)).toBe(false);
});

test("a deleted comment and its author's name leave the database file", async () => {
  const db = await testDb();
  const [{ file }] = await db.$queryRawUnsafe<[{ file: string }]>("PRAGMA database_list");
  const store = new PrismaStore(db);
  const comment = (n: number, who: string) =>
    store.createFeedback({
      projectName: "p",
      clientId: `c${n}`,
      type: "bug",
      message: `${who}-text `.repeat((n % 30) * 10 + 1),
      status: "open",
      url: "/",
      viewport: "1x1",
      userAgent: "",
      authorName: `${who}-name`,
      authorEmail: "a@b.test",
      annotations: [],
    });
  for (let n = 0; n < 200; n++) {
    const { id } = await comment(n, n % 2 ? "kept" : "deleted");
    await store.updateFeedback(id, { status: "resolved", resolvedAt: new Date() });
    if (n % 2 === 0) await store.deleteFeedback(id);
  }
  await db.$disconnect();

  const dir = dirname(file);
  const bytes = Buffer.concat(readdirSync(dir).map((name) => readFileSync(join(dir, name))));
  expect(bytes.includes("kept-text")).toBe(true);
  expect(bytes.includes("deleted-text")).toBe(false);
  expect(bytes.includes("deleted-name")).toBe(false);
});
