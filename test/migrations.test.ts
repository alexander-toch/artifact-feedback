import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { expect, onTestFinished, test } from "vitest";
import { Artifacts } from "../src/artifacts.ts";
import { openDb } from "../src/db.ts";

const migrate = (dir: string, schema: string) =>
  execFileSync("npx", ["prisma", "migrate", "deploy", "--schema", schema], {
    env: { ...process.env, CHECKPOINT_DISABLE: "1", DATABASE_URL: `file:${join(dir, "artifacts.db")}` },
    stdio: ["ignore", "ignore", "inherit"],
  });

// A database as the version with this newest migration leaves it.
function before(newest: string): string {
  const dir = mkdtempSync(join(tmpdir(), "af-migrate-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync("prisma/sqlite", join(dir, "old"), {
    recursive: true,
    filter: (path) => (/\/(\d{14}_\w+)/.exec(path)?.[1] ?? "") <= newest,
  });
  migrate(dir, join(dir, "old/schema.prisma"));
  return dir;
}

test("content written by the previous release stays, before and after the migration, and what it left goes", async () => {
  const dir = before("20261222000000_init");
  const hash = createHash("sha256").update("kept").digest("hex");
  const old = new DatabaseSync(join(dir, "artifacts.db"));
  old.exec(`
    INSERT INTO Artifact (id, slug, title) VALUES ('a', 'slug', 'Kept');
    INSERT INTO Version (artifactId, number) VALUES ('a', 1);
    INSERT INTO Blob VALUES ('${hash}', 4), ('unused', 1);
    INSERT INTO VersionFile VALUES ('a', 1, 'index.html', 'text/html', '${hash}');
    INSERT INTO BlobChunk VALUES ('${hash}', 0, '${btoa("kept")}'), ('unused', 0, 'YQ=='),
      ('interrupted', 0, 'YQ=='), ('interrupted', 1, 'YQ==')`);
  old.close();

  migrate(dir, "prisma/sqlite/schema.prisma");

  const db = await openDb(dir);
  onTestFinished(() => db.$disconnect());
  const artifacts = new Artifacts(db);
  const [file] = await artifacts.files("a", 1);
  expect(file).toMatchObject({ path: "index.html", hash, size: 4 });
  expect(await text(artifacts.read(file))).toBe("kept");
  expect(await db.$queryRawUnsafe("PRAGMA foreign_key_check")).toEqual([]);
  expect(await db.blobChunk.groupBy({ by: "hash", orderBy: { hash: "asc" } })).toEqual(
    [hash, "unused"].map((each) => ({ hash: each })),
  );

  // As the previous release writes after a rollback, the second upload being cut short.
  const later = createHash("sha256").update("later").digest("hex");
  for (const statement of [
    `INSERT INTO BlobChunk (hash, "index", data) VALUES ('${later}', 0, '${btoa("later")}')`,
    `INSERT INTO Blob (hash, size) VALUES ('${later}', 5)`,
    "INSERT INTO Version (artifactId, number) VALUES ('a', 2)",
    `INSERT INTO VersionFile VALUES ('a', 2, 'index.html', 'text/html', '${later}')`,
    `INSERT INTO BlobChunk (hash, "index", data) VALUES ('interrupted', 0, 'YQ==')`,
  ]) {
    await db.$executeRawUnsafe(statement);
  }
  const [second] = await artifacts.files("a", 2);
  expect(await text(artifacts.read(second))).toBe("later");
  expect(await artifacts.removeUnusedContent()).toBe(2);
  expect(await db.blobChunk.count()).toBe(2);

  await artifacts.delete("slug");
  expect(await db.blob.count()).toBe(0);
  expect(await db.blobChunk.count()).toBe(0);
});

test("comments keep everything when they get tied to their artifact, and orphaned ones go", async () => {
  const dir = before("20261223000000_blob_complete");
  const file = join(dir, "artifacts.db");
  const old = new DatabaseSync(file);
  old.exec(`
    INSERT INTO Artifact (id, slug, title) VALUES ('a', 'slug-a', 'A'), ('b', 'slug-b', 'B');
    INSERT INTO SitepingFeedback VALUES
      ('1', 'a', 'bug', 'Größe
        falsch', 'resolved', '/index.html#/x', 'v1', 'data:,x', '{"xPct":0.5}', '{"console":[]}', '1x2', 'agent',
        'Ann', 'ann@x.test', 'c1', 1766500000123, 1766400000456, 1766500000789),
      ('2', 'b', 'question', 'Why?', 'wont_fix', '/', NULL, NULL, NULL, NULL, '1x1', '', 'Bob', 'b@x.test', 'c2',
        NULL, '2026-12-22 10:00:00', 1766400000000),
      ('3', 'gone', 'bug', 'Orphan', 'open', '/', 'v1', NULL, NULL, NULL, '1x1', '', 'Eve', 'e@x.test', 'c3',
        NULL, 1766400000000, 1766400000000);
    INSERT INTO SitepingAnnotation SELECT 'n' || id, id, 'p', '/p', 'text', 'P', 'el', 'pre', 'suf', '1:2:3', 'near', 'key',
      0.1, 0.2, 0.3, 0.4, 5.5, 6.5, 1280, 720, 2.5, 1766400000001 FROM SitepingFeedback;
    INSERT INTO SitepingComment SELECT 'r' || id, id, 'Reply', 'Dana', 'd@x.test', 'team', 'rc' || id, 1766400000002
      FROM SitepingFeedback`);
  const stored = (db: DatabaseSync) =>
    [
      "SELECT * FROM SitepingFeedback WHERE id <> '3' ORDER BY id",
      "SELECT * FROM SitepingAnnotation WHERE feedbackId <> '3' ORDER BY id",
      "SELECT * FROM SitepingComment WHERE feedbackId <> '3' ORDER BY id",
    ].map((sql) => db.prepare(sql).all());
  const kept = stored(old);
  expect(kept.map((rows) => rows.length)).toEqual([2, 2, 2]);
  old.close();

  migrate(dir, "prisma/sqlite/schema.prisma");

  const db = new DatabaseSync(file);
  onTestFinished(() => db.close());
  expect(stored(db)).toEqual(kept);
  const count = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
  expect(["SitepingFeedback", "SitepingAnnotation", "SitepingComment"].map(count)).toEqual([2, 2, 2]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  db.exec("DELETE FROM Artifact WHERE id = 'a'");
  expect(["SitepingFeedback", "SitepingAnnotation", "SitepingComment"].map(count)).toEqual([1, 1, 1]);
});
