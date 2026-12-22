import { serve } from "@hono/node-server";
import { PrismaStore } from "@siteping/adapter-prisma";
import { createApp } from "./app.ts";
import { Artifacts } from "./artifacts.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const db = await openDb(config.dataDir);
const app = createApp({ config, artifacts: new Artifacts(db), comments: new PrismaStore(db) });

serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`Listening on port ${port}`);
});
