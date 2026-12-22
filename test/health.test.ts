import { PrismaStore } from "@siteping/adapter-prisma";
import { expect, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { testDb } from "./helpers.ts";

async function setup() {
  const config = loadConfig({
    PUBLIC_URL: "https://example.com",
    PUBLISH_TOKEN: "t".repeat(32),
    SECRET: "s".repeat(32),
  });
  const db = await testDb();
  const app = createApp({ config, db, artifacts: new Artifacts(db), comments: new PrismaStore(db) });
  const health = async () => {
    const res = await app.request("/healthz");
    return [res.status, await res.json()];
  };
  return { db, health };
}

test("/healthz answers 503 while the database is blocked, and recovers", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { db, health } = await setup();
  expect(await health()).toEqual([200, { ok: true }]);

  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let transaction: Promise<void> | undefined;
  await new Promise<void>((blocked) => {
    transaction = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        blocked();
        await released;
      },
      { timeout: 10_000 },
    );
  });
  expect(await health()).toEqual([503, { ok: false }]);

  release();
  await transaction;
  expect(await health()).toEqual([200, { ok: true }]);
});

test("/healthz answers 503 when the database fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { db, health } = await setup();
  vi.spyOn(db, "$queryRaw").mockRejectedValue(new Error("disk I/O error"));
  expect(await health()).toEqual([503, { ok: false }]);
});
