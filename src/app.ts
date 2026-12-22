import { Hono } from "hono";
import type { Config } from "./config.ts";

export type AppDeps = { config: Config };

export function createApp(_deps: AppDeps): Hono {
  const app = new Hono();
  app.get("/healthz", (c) => c.json({ ok: true }));
  return app;
}
