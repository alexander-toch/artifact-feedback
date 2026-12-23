import { readdirSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { PrismaBetterSQLite3 } from "@prisma/adapter-better-sqlite3";
import sqlite, { type PrismaClient } from "../generated/sqlite/index.js";
import { exclusive } from "./exclusive.ts";

export type Db = PrismaClient;

// Kept free, so that comments and deletions still work when uploads no longer fit.
const RESERVE_BYTES = 100 * 1024 * 1024;
const BUSY_TIMEOUT_MS = 5000;
const DISK_FULL = "The server's disk is almost full. Delete artifacts or enlarge the volume.";

export class DiskAlmostFull extends Error {
  override name = "DiskAlmostFull";
  constructor() {
    super(DISK_FULL);
  }
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

// Until the next COMMIT that works. Prisma throws P2028 instead of SQLite's error, without a link to it.
let failedCommit: unknown;
const sqliteError = (error: unknown) => (codeOf(error) === "P2028" && failedCommit) || error;

// Logs the error and gives the answer to it.
export function diskFull(error: unknown): { error: string } {
  console.error("The disk is full or almost full", sqliteError(error));
  return { error: DISK_FULL };
}

export const isDiskFull = (error: unknown): boolean =>
  error instanceof DiskAlmostFull || codeOf(sqliteError(error)) === "SQLITE_FULL";

// A comment whose artifact was deleted while it was on its way.
export const isArtifactGone = (error: unknown): boolean => codeOf(error) === "P2003";

// The stock adapter has one connection and runs plain queries inside whatever transaction is open on it,
// so another request's rollback would discard them. Here they wait for the transaction to end.
class IsolatedSqlite extends PrismaBetterSQLite3 {
  emptyLogAfterDeletion = async () => {};

  override async connect() {
    const db = await super.connect();
    const queue = exclusive();
    let deleted = false;
    const watched =
      <T>(run: (query: Query) => Promise<T>) =>
      (query: Query) => {
        if (/^\s*DELETE/i.test(query.sql)) deleted = true;
        return run(query);
      };
    const queryRaw = watched(db.queryRaw.bind(db));
    const executeRaw = watched(db.executeRaw.bind(db));
    const startTransaction = db.startTransaction.bind(db);

    this.emptyLogAfterDeletion = () =>
      queue(async () => {
        if (!deleted) return;
        const pragma = (sql: string) => queryRaw({ sql: `PRAGMA ${sql}`, args: [], argTypes: [] });
        // A reader in another process would block every request for the usual timeout.
        await pragma("busy_timeout=0");
        try {
          const [[busy]] = (await pragma("wal_checkpoint(TRUNCATE)")).rows;
          deleted = Number(busy) !== 0;
        } finally {
          await pragma(`busy_timeout=${BUSY_TIMEOUT_MS}`);
        }
      });
    db.queryRaw = (query) => queue(() => queryRaw(query));
    db.executeRaw = (query) => queue(() => executeRaw(query));
    db.startTransaction = (level) =>
      new Promise((started, failed) => {
        void queue(
          () =>
            new Promise<void>((ended) => {
              startTransaction(level).then(
                (tx) => {
                  tx.queryRaw = watched(tx.queryRaw.bind(tx));
                  tx.executeRaw = watched(tx.executeRaw.bind(tx));
                  started(endingWith(tx, ended));
                },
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

type Query = Parameters<Awaited<ReturnType<PrismaBetterSQLite3["connect"]>>["queryRaw"]>[0];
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
      const changes = await executeRaw(query);
      if (query.sql === "COMMIT") failedCommit = undefined;
      return changes;
    } catch (error) {
      if (query.sql === "COMMIT") {
        failedCommit = error;
        await executeRaw({ sql: "ROLLBACK", args: [], argTypes: [] }).catch(() => {});
      }
      if (query.sql === "COMMIT" || query.sql === "ROLLBACK") await tx.rollback();
      // SQLite already rolled back by itself, for example on a full disk.
      if (query.sql === "ROLLBACK" && /no transaction is active/.test(String(error))) return 0;
      throw error;
    }
  };
  return tx;
}

const adapters = new WeakMap<Db, IsolatedSqlite>();

export async function openDb(dataDir: string): Promise<Db> {
  const adapter = new IsolatedSqlite({ url: `file:${resolve(dataDir, "artifacts.db")}` });
  const db = new sqlite.PrismaClient({ adapter });
  adapters.set(db, adapter);
  const pragmas = [
    "journal_mode=WAL",
    `busy_timeout=${BUSY_TIMEOUT_MS}`,
    "synchronous=NORMAL",
    "foreign_keys=ON",
    // Or deleted comments and names stay readable in the file.
    "secure_delete=ON",
  ];
  for (const pragma of pragmas) {
    await db.$queryRawUnsafe(`PRAGMA ${pragma}`);
  }
  return db;
}

// Until later writes replace it, deleted text stays readable in the write-ahead log.
export async function emptyLogAfterDeletion(db: Db): Promise<void> {
  await adapters.get(db)?.emptyLogAfterDeletion();
}

// Throws unless content of this size fits and leaves the reserve, or a fifth of a small volume, free.
export async function requireSpace(db: Db, contentBytes: number): Promise<void> {
  if (!(await hasSpace(db, (contentBytes * 4) / 3, 1))) throw new DiskAlmostFull();
}

// Half the reserve is left for deleting, which needs room as well.
export const hasSpaceForComment = (db: Pick<Db, "$queryRaw">) => hasSpace(db, 0, 0.5);

async function hasSpace(db: Pick<Db, "$queryRaw">, bytes: number, reserves: number): Promise<boolean> {
  const [{ file, unused }] = await db.$queryRaw<[{ file: string; unused: bigint }]>`
    SELECT file, freelist_count * page_size AS unused
    FROM pragma_database_list, pragma_freelist_count, pragma_page_size WHERE name = 'main'`;
  const { bavail, blocks, bsize } = await statfs(dirname(file));
  // Some network file systems do not tell their size.
  if (blocks === 0) return true;
  const reserve = Math.min(RESERVE_BYTES, (blocks * bsize) / 5);
  return bavail * bsize + Number(unused) >= bytes + reserve * reserves;
}

// Migrations in the database that this version does not have.
export async function unknownMigrations(db: Db): Promise<string[]> {
  const known = readdirSync(new URL("../prisma/sqlite/migrations", import.meta.url));
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT migration_name AS name FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY name`;
  return rows.map(({ name }) => name).filter((name) => !known.includes(name));
}
