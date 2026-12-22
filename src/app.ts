import type { SitepingStore } from "@siteping/server";
import { Hono } from "hono";
import { apiRoutes } from "./api.ts";
import type { Artifacts } from "./artifacts.ts";
import { commentRoutes } from "./comments.ts";
import type { Config } from "./config.ts";
import { contentRoutes } from "./content.ts";
import { publicRoutes } from "./public.ts";
import { reviewRoutes } from "./review.ts";

export type AppDeps = {
  config: Config;
  artifacts: Artifacts;
  comments: SitepingStore;
  bodyIdleMs?: number;
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.route("/", publicRoutes(deps));
  app.route("/", reviewRoutes(deps));
  app.route("/", contentRoutes(deps));
  // Everything under /api needs the publish token, so routes that must not are registered above apiRoutes.
  app.route("/api/siteping", commentRoutes(deps));
  app.route("/api", apiRoutes(deps));
  app.notFound((c) =>
    /^\/api(\/|$)/.test(c.req.path) ? c.json({ error: "Not found" }, 404) : c.text("404 Not Found", 404),
  );
  return app;
}
