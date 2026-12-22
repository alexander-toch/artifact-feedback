import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaBetterSQLite3 } from "@prisma/adapter-better-sqlite3";
import sqlite, { type PrismaClient } from "../generated/sqlite/index.js";
import { exclusive } from "./exclusive.ts";

export type Db = PrismaClient;

// The stock adapter has one connection and runs plain queries inside whatever transaction is open on it,
// so another request's rollback would discard them. Here they wait for the transaction to end.
class IsolatedSqlite extends PrismaBetterSQLite3 {
  override async connect() {
    const db = await super.connect();
    const queue = exclusive();
    const queryRaw = db.queryRaw.bind(db);
    const executeRaw = db.executeRaw.bind(db);
    const startTransaction = db.startTransaction.bind(db);

    db.queryRaw = (query) => queue(() => queryRaw(query));
    db.executeRaw = (query) => queue(() => executeRaw(query));
    db.startTransaction = (level) =>
      new Promise((started, failed) => {
        void queue(
          () =>
            new Promise<void>((ended) => {
              startTransaction(level).then(
                (tx) => started(endingWith(tx, ended)),
                (error) => {
                  failed(error);
                  ended();
                },
              );
            }),
        );
      });
    return db;
  }
}

type Transaction = Awaited<
  ReturnType<Awaited<ReturnType<PrismaBetterSQLite3["connect"]>>["startTransaction"]>
>;

function endingWith(tx: Transaction, ended: () => void): Transaction {
  const executeRaw = tx.executeRaw.bind(tx);
  const commit = tx.commit.bind(tx);
  const rollback = tx.rollback.bind(tx);
  tx.commit = () => commit().finally(ended);
  tx.rollback = () => rollback().finally(ended);
  // Prisma skips commit() and rollback() when their statement fails, which would block the database for good.
  tx.executeRaw = async (query) => {
    try {
      return await executeRaw(query);
    } catch (error) {
      if (query.sql === "COMMIT")
        await executeRaw({ sql: "ROLLBACK", args: [], argTypes: [] }).catch(() => {});
      if (query.sql === "COMMIT" || query.sql === "ROLLBACK") await tx.rollback();
      // SQLite already rolled back by itself, for example on a full disk.
      if (query.sql === "ROLLBACK" && /no transaction is active/.test(String(error))) return 0;
      throw error;
    }
  };
  return tx;
}

export async function openDb(dataDir: string): Promise<Db> {
  const db = new sqlite.PrismaClient({
    adapter: new IsolatedSqlite({ url: `file:${resolve(dataDir, "artifacts.db")}` }),
  });
  for (const pragma of ["journal_mode=WAL", "busy_timeout=5000", "synchronous=NORMAL", "foreign_keys=ON"]) {
    await db.$queryRawUnsafe(`PRAGMA ${pragma}`);
  }
  return db;
}

// Migrations in the database that this version does not have.
export async function unknownMigrations(db: Db): Promise<string[]> {
  const known = readdirSync(new URL("../prisma/sqlite/migrations", import.meta.url));
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT migration_name AS name FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY name`;
  return rows.map(({ name }) => name).filter((name) => !known.includes(name));
}
