import { setTimeout } from "node:timers/promises";
import { expect, test } from "vitest";
import { unknownMigrations } from "../src/db.ts";
import { testDb } from "./helpers.ts";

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
