import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "./app.ts";
import { type Artifacts, NotFound } from "./artifacts.ts";
import { pickLocale, t } from "./i18n.ts";
import { Limiter } from "./limiter.ts";
import { accentColors, artifactPage, notFoundPage, passwordPage } from "./review-page.ts";
import { signGrant, signSession, verifySession } from "./tokens.ts";

type Env = { Variables: { nonce: string; artifact: Awaited<ReturnType<Artifacts["get"]>> } };

const COOKIE = "af_session";
const COOKIE_SECONDS = 30 * 86_400;
const MAX_FORM_BYTES = 4 * 1024;
const VERSION = /^[1-9]\d{0,8}$/;

// frame-src also governs what an artifact opens in its own frame: links, downloads, mail and phone.
const policy = (nonce: string) =>
  [
    "default-src 'none'",
    "script-src 'self'",
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "frame-src 'self' https: http: data: blob: mailto: tel: sms:",
  ].join("; ");

const digest = (value: string) => createHash("sha256").update(value).digest();

export function reviewRoutes({ config, artifacts }: AppDeps): Hono {
  const review = new Hono<Env>();
  const { brand, secret, reviewPassword } = config;
  const passwordDigest = digest(reviewPassword ?? "");
  const failures = new Limiter(10, 10 * 60_000);

  const frame = (c: Context<Env>) => ({
    brand,
    locale: pickLocale(c.req.header("accept-language")),
    nonce: c.get("nonce"),
  });

  const allowed = (c: Context<Env>) =>
    !reviewPassword || verifySession(secret, reviewPassword, getCookie(c, COOKIE) ?? "");

  const passwordForm = (c: Context<Env>, version?: string, error?: "wrongPassword" | "tooManyAttempts") => {
    const page = frame(c);
    return passwordPage(page, {
      action: `/a/${c.get("artifact").slug}/unlock`,
      version: VERSION.test(version ?? "") ? version : undefined,
      error: error && t(page.locale)[error],
    });
  };

  // After next(), so that the not-found page gets the headers too.
  review.use("/a/*", async (c, next) => {
    const nonce = randomBytes(16).toString("base64url");
    c.set("nonce", nonce);
    await next();
    c.res.headers.set("Content-Security-Policy", policy(nonce));
    c.res.headers.set("Cache-Control", "no-store");
    c.res.headers.set("Referrer-Policy", "no-referrer");
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("X-Robots-Tag", "noindex");
  });

  review.onError((error, c) => {
    if (error instanceof NotFound) return c.html(notFoundPage(frame(c)), 404);
    console.error(error);
    return c.text("500 Internal Server Error", 500);
  });

  const findArtifact = createMiddleware<Env>(async (c, next) => {
    c.set("artifact", await artifacts.get(c.req.param("slug") ?? ""));
    await next();
  });

  review.get("/a/:slug", findArtifact, (c) => {
    const artifact = c.get("artifact");
    const { id, slug, title, latest, versions } = artifact;
    const v = c.req.query("v");
    if (!allowed(c)) return c.html(passwordForm(c, v));

    const version = v === undefined ? latest : VERSION.test(v) ? Number(v) : 0;
    if (!versions.some(({ number }) => number === version)) throw new NotFound();

    const write = version === latest;
    const grant = signGrant(secret, { artifactId: id, slug, version, write });
    const page = frame(c);
    const data = {
      url: `/a/${slug}`,
      version,
      latest,
      locale: page.locale,
      // SitePing writes white on it.
      color: brand.color ? accentColors(brand.color).underWhite : null,
      write,
    };
    return c.html(artifactPage(page, { title, versions, grant }, data));
  });

  review.get("/a/:slug/", findArtifact, (c) => {
    const v = c.req.query("v") ?? "";
    return c.redirect(`/a/${c.get("artifact").slug}${VERSION.test(v) ? `?v=${v}` : ""}`);
  });

  review.get("/a/:slug/latest", findArtifact, (c) =>
    allowed(c)
      ? c.json({ version: c.get("artifact").latest })
      : c.json({ error: "Open the review page and enter the password" }, 401),
  );

  // Reached by reloading the address of a refused form.
  review.get("/a/:slug/unlock", findArtifact, (c) => c.redirect(`/a/${c.get("artifact").slug}`));

  review.post(
    "/a/:slug/unlock",
    findArtifact,
    bodyLimit({
      maxSize: MAX_FORM_BYTES,
      onError: (c) => c.html(passwordForm(c, undefined, "wrongPassword"), 413),
    }),
    async (c) => {
      const { slug, versions } = c.get("artifact");
      const { password, v } = await c.req.parseBody().catch((): Record<string, unknown> => ({}));
      const version = typeof v === "string" ? v : "";

      if (reviewPassword) {
        const wait = failures.retryAfter(slug);
        if (wait > 0) {
          c.header("Retry-After", String(wait));
          return c.html(passwordForm(c, version, "tooManyAttempts"), 429);
        }
        if (typeof password !== "string" || !timingSafeEqual(digest(password), passwordDigest)) {
          failures.hit(slug);
          return c.html(passwordForm(c, version, "wrongPassword"), 401);
        }
        setCookie(c, COOKIE, signSession(secret, reviewPassword), {
          path: "/",
          maxAge: COOKIE_SECONDS,
          httpOnly: true,
          sameSite: "Lax",
          secure: config.publicUrl.startsWith("https:"),
        });
      }
      const known = VERSION.test(version) && versions.some(({ number }) => number === Number(version));
      return c.redirect(`/a/${slug}${known ? `?v=${version}` : ""}`, 303);
    },
  );

  return new Hono().route("/", review);
}
