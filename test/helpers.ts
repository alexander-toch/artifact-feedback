import { cpSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { inject, onTestFinished } from "vitest";
import { type Db, openDb } from "../src/db.ts";

export async function testDb(): Promise<Db> {
  const templateDir = inject("templateDir");
  const dataDir = mkdtempSync(join(templateDir, "db-"));
  cpSync(join(templateDir, "artifacts.db"), join(dataDir, "artifacts.db"));
  const db = await openDb(dataDir);
  onTestFinished(() => db.$disconnect());
  return db;
}
