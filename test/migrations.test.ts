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

test("content written by the previous release stays, before and after the migration, and what it left goes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "af-migrate-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync("prisma/sqlite", join(dir, "first"), {
    recursive: true,
    filter: (path) => !/\/\d{14}_/.test(path) || path.includes("20261222000000_init"),
  });
  migrate(dir, join(dir, "first/schema.prisma"));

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
