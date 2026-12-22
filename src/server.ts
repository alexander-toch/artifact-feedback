import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { PrismaStore } from "@siteping/adapter-prisma";
import { createApp } from "./app.ts";
import { Artifacts } from "./artifacts.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { startExpiry } from "./expiry.ts";
import { shutdownOnSignal } from "./shutdown.ts";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const db = await openDb(config.dataDir);
const artifacts = new Artifacts(db);
const app = createApp({ config, db, artifacts, comments: new PrismaStore(db) });
let stopExpiry = async () => {};

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`Listening on port ${port}`);
  stopExpiry = startExpiry(artifacts, config.expireAfterDays);
});
shutdownOnSignal(
  server as Server,
  () => stopExpiry(),
  () => db.$disconnect(),
);
