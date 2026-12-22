import { createSitepingHandler } from "@siteping/server";
import { type Context, Hono } from "hono";
import { failWhenIdle } from "./api.ts";
import type { AppDeps } from "./app.ts";
import { Limiter } from "./limiter.ts";
import { cleanName, GRANT_HEADER, PLACEHOLDER_EMAIL } from "./shared.ts";
import { type Grant, verifyGrant } from "./tokens.ts";
import { UploadError } from "./upload.ts";

// Comments and replies of one artifact, which bounds the memory a list request can take.
export const MAX_COMMENTS_PER_ARTIFACT = 2000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_URL = 500;
const WRITES_PER_MINUTE = 60;
const BODY_IDLE_MS = 30_000;
// Allowed for a write grant only; anything not named here is refused, the delete actions included.
const WRITES = new Set(["create", "update", "createComment"]);

const reviewerName = (name: string) => cleanName(name) || "Guest";

// Reads just past the limit and no further: SitePing then answers 413 itself.
async function readText(body: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BODY_BYTES) break;
  }
  return Buffer.concat(chunks).toString();
}

function badPageUrl(body: string): boolean {
  try {
    const url = JSON.parse(body)?.url;
    // SitePing stores it trimmed.
    return typeof url === "string" && !(url.trim().startsWith("/") && url.trim().length <= MAX_URL);
  } catch {
    return false;
  }
}

export function commentRoutes({ config, artifacts, comments, bodyIdleMs = BODY_IDLE_MS }: AppDeps): Hono {
  const writes = new Limiter(WRITES_PER_MINUTE, 60_000);
  // Requests whose grant was checked, so that SitePing does not check it again.
  const grants = new WeakMap<Request, Grant>();
  const touch = (_: unknown, { principal }: { principal: Grant }) => artifacts.touch(principal.artifactId);

  const handler = createSitepingHandler<Grant>({
    store: comments,
    allowedOrigins: ["null", config.publicUrl],
    maxBodyBytes: MAX_BODY_BYTES,
    access: {
      authenticate: (request) => grants.get(request),
      authorize: ({ principal, action, projectName }) =>
        projectName === principal.artifactId &&
        (action === "list" || (principal.write && WRITES.has(action))),
      canReadAuthorEmail: () => false,
      canCommentAsTeam: () => false,
    },
    beforeCreate: (input, { principal }) => ({
      ...input,
      authorName: reviewerName(input.authorName),
      authorEmail: PLACEHOLDER_EMAIL,
      urlPattern: `v${principal.version}`,
      userAgent: "",
      screenshotDataUrl: null,
      screenshotRegion: null,
      diagnostics: null,
    }),
    beforeComment: (input) => ({
      ...input,
      authorName: reviewerName(input.authorName),
      authorEmail: PLACEHOLDER_EMAIL,
      authorRole: "client",
    }),
    presentFeedback: (feedback, { principal }) =>
      !feedback.urlPattern || feedback.urlPattern === `v${principal.version}`
        ? feedback
        : { ...feedback, message: `[${feedback.urlPattern}] ${feedback.message}` },
    hooks: { onCreated: touch, onCommentCreated: touch },
  });

  // The preflight answer carries the CORS headers SitePing puts on every response to this origin.
  const refuse = (request: Request, status: number, error: string, extra: Record<string, string> = {}) => {
    const headers = new Headers(handler.OPTIONS(request).headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return Response.json({ error }, { status, headers });
  };

  const grantOf = async (c: Context) => {
    const grant = verifyGrant(config.secret, c.req.header(GRANT_HEADER) ?? "");
    if (!grant || !(await artifacts.isCurrent(grant.artifactId, grant.slug))) return null;
    grants.set(c.req.raw, grant);
    return grant;
  };

  const routes = new Hono();

  routes.onError((error, c) => {
    if (!c.req.raw.signal.aborted) console.error(error);
    return refuse(c.req.raw, 500, "Internal server error");
  });

  routes.options("/", (c) => handler.OPTIONS(c.req.raw));

  routes.get("/", async (c) => {
    await grantOf(c);
    return handler.GET(c.req.raw);
  });

  routes.on(["POST", "PATCH", "DELETE"], "/", async (c) => {
    const method = c.req.method as "POST" | "PATCH" | "DELETE";
    const grant = await grantOf(c);
    // Without a grant the body stays unread and SitePing answers 401.
    if (!grant) return handler[method](c.req.raw);

    if (!writes.hit(grant.artifactId)) {
      return refuse(c.req.raw, 429, "Too many comments at once, try again shortly", {
        "Retry-After": String(writes.retryAfter(grant.artifactId)),
        "Access-Control-Expose-Headers": "X-Siteping-Protocol, Retry-After",
      });
    }

    let body: string;
    try {
      body = await readText(failWhenIdle(c.req.raw.body ?? new Blob().stream(), bodyIdleMs));
    } catch (error) {
      if (!(error instanceof UploadError)) throw error;
      return refuse(c.req.raw, error.status, error.message);
    }
    if (method === "POST" && badPageUrl(body)) {
      return refuse(c.req.raw, 400, `url must be a path starting with / of at most ${MAX_URL} characters`);
    }

    // A POST adds a comment or a reply. Writes running at the same time may overshoot a little.
    const creates = method === "POST" && grant.write;
    if (creates && (await artifacts.countComments(grant.artifactId)) >= MAX_COMMENTS_PER_ARTIFACT) {
      return refuse(
        c.req.raw,
        409,
        `This page has reached its limit of ${MAX_COMMENTS_PER_ARTIFACT} comments`,
      );
    }

    const request = new Request(c.req.url, { method, headers: c.req.raw.headers, body });
    grants.set(request, grant);
    return handler[method](request);
  });

  return routes;
}
