import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { PrismaStore } from "@siteping/adapter-prisma";
import { createApp } from "./app.ts";
import { Artifacts } from "./artifacts.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { openDb, unknownMigrations } from "./db.ts";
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
const unknown = await unknownMigrations(db);
if (unknown.length > 0) {
  console.warn(`Warning: a newer version last used this database. Unknown migrations: ${unknown.join(", ")}`);
}
const artifacts = new Artifacts(db);
const app = createApp({ config, db, artifacts, comments: new PrismaStore(db) });
let stopExpiry = async () => {};

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  const { VERSION, COMMIT } = process.env;
  const { publicUrl, maxUploadBytes, reviewPassword, expireAfterDays } = config;
  console.log(
    `artifact-feedback ${VERSION || "dev"}${COMMIT ? ` (${COMMIT.slice(0, 7)})` : ""} on port ${port} for ${publicUrl}:`,
    `uploads up to ${maxUploadBytes / 1024 / 1024} MB,`,
    `review password ${reviewPassword ? "on" : "off"},`,
    `expiry ${expireAfterDays ? `after ${expireAfterDays} days` : "off"}`,
  );
  stopExpiry = startExpiry(artifacts, db, config.expireAfterDays);
});
shutdownOnSignal(
  server as Server,
  () => stopExpiry(),
  () => db.$disconnect(),
);
