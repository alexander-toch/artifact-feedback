import type { SitepingStore } from "@siteping/server";
import { Hono } from "hono";
import { apiRoutes } from "./api.ts";
import type { Artifacts } from "./artifacts.ts";
import { commentRoutes } from "./comments.ts";
import type { Config } from "./config.ts";
import { contentRoutes } from "./content.ts";
import type { Db } from "./db.ts";
import { BODY_IDLE_MS, bodyQueue, requestLine } from "./http.ts";
import { publicRoutes } from "./public.ts";
import { reviewRoutes } from "./review.ts";

export type AppDeps = {
  config: Config;
  db: Pick<Db, "$queryRaw">;
  artifacts: Artifacts;
  comments: SitepingStore;
  bodyIdleMs?: number;
};

const HEALTH_TIMEOUT_MS = 2000;

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const bodies = bodyQueue(deps.bodyIdleMs ?? BODY_IDLE_MS);
  app.get("/healthz", async (c) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, fail) => {
      const error = new Error(`The database did not answer within ${HEALTH_TIMEOUT_MS} ms`);
      timer = setTimeout(fail, HEALTH_TIMEOUT_MS, error);
    });
    try {
      await Promise.race([deps.db.$queryRaw`SELECT 1`, timeout]);
      return c.json({ ok: true });
    } catch (error) {
      console.error("Health check failed", error);
      return c.json({ ok: false }, 503);
    } finally {
      clearTimeout(timer);
    }
  });
  app.route("/", publicRoutes(deps));
  app.route("/", reviewRoutes(deps));
  app.route("/", contentRoutes(deps, bodies));
  // Everything under /api needs the publish token, so routes that must not are registered above apiRoutes.
  app.route("/api/siteping", commentRoutes(deps));
  app.route("/api", apiRoutes(deps, bodies));
  app.onError((error, c) => {
    console.error(requestLine(c), error);
    return c.text("Internal Server Error", 500);
  });
  app.notFound((c) =>
    /^\/api(\/|$)/.test(c.req.path) ? c.json({ error: "Not found" }, 404) : c.text("404 Not Found", 404),
  );
  return app;
}
