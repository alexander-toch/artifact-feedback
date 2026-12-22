import { serve } from "@hono/node-server";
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

const artifacts = new Artifacts(await openDb(config.dataDir));

serve({ fetch: createApp({ config, artifacts }).fetch, port: config.port }, ({ port }) => {
  console.log(`Listening on port ${port}`);
});
