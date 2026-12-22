import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

serve({ fetch: createApp({ config }).fetch, port: config.port }, ({ port }) => {
  console.log(`Listening on port ${port}`);
});
