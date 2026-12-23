import { createHash } from "node:crypto";
import { createSitepingHandler } from "@siteping/server";
import { type Context, Hono } from "hono";
import { safeAnchor } from "./anchor.ts";
import type { AppDeps } from "./app.ts";
import { DiskAlmostFull, diskFull, hasSpaceForComment, isArtifactGone, isDiskFull } from "./db.ts";
import { exclusive } from "./exclusive.ts";
import {
  BODY_IDLE_MS,
  bindings,
  failWhenIdle,
  matches,
  requestLine,
  SMALL_BODY_BYTES,
  UploadError,
  whenSentOrClosed,
} from "./http.ts";
import { Limiter } from "./limiter.ts";
import {
  cleanName,
  GRANT_HEADER,
  MAX_COMMENT,
  MAX_COMMENTS_PER_ARTIFACT,
  MAX_URL,
  PLACEHOLDER_EMAIL,
  plainText,
  versionTag,
} from "./shared.ts";
import { type Grant, verifyGrant } from "./tokens.ts";

// Unfinished list responses, which are what a client that does not read keeps in memory.
const MAX_LISTS_PER_ARTIFACT = 4;
const MAX_LISTS = 6;
// A path, not another host: no second slash or backslash, nothing a browser would drop before reading it.
const PAGE_PATH = /^\/(?![/\\])\P{Cc}*$/u;
// SitePing's own pattern.
const CLIENT_ID = /^[a-zA-Z0-9_-]+$/;
const WRITES_PER_MINUTE = 60;
// Allowed for a write grant only; anything not named here is refused, the delete actions included.
const WRITES = new Set(["create", "update", "createComment"]);

const reviewerName = (name: string) => cleanName(name) || "Guest";

// Null when the body is over the limit.
async function readBody(body: ReadableStream<Uint8Array>): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > SMALL_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// SitePing gets the value written out again, so what is cleaned and checked here is exactly what it reads.
function parseBody(bytes: Buffer): { value: Record<string, unknown>; json: string } | null {
  try {
    // TextDecoder, as SitePing: it drops a byte order mark.
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    const value = Object(parsed);
    for (const key of ["message", "body"]) {
      if (typeof value[key] === "string") value[key] = plainText(value[key]);
    }
    return { value, json: JSON.stringify(parsed) };
  } catch {
    return null;
  }
}

// SitePing stores url and reply trimmed, and the message as it is.
function problemWith({ url, message, body }: Record<string, unknown>): string | undefined {
  if (typeof url === "string" && !(url.trim().length <= MAX_URL && PAGE_PATH.test(url.trim()))) {
    return `url must be a path starting with / of at most ${MAX_URL} characters`;
  }
  const texts = [message, typeof body === "string" ? body.trim() : body].filter((t) => typeof t === "string");
  if (texts.some((text) => !text.trim())) return "A comment or reply needs some text";
  if (texts.some((text) => text.length > MAX_COMMENT)) {
    return `A comment or reply has at most ${MAX_COMMENT} characters`;
  }
}

async function withTag(request: Request, response: Response): Promise<Response> {
  if (response.status !== 200) return response;
  const body = await response.arrayBuffer();
  const etag = `"${createHash("sha256").update(new Uint8Array(body)).digest("base64url")}"`;
  const headers = new Headers(response.headers);
  headers.set("ETag", etag);
  headers.append("Access-Control-Expose-Headers", "ETag");
  const unchanged = matches(request.headers.get("if-none-match") ?? "", etag);
  return new Response(unchanged ? null : body, { status: unchanged ? 304 : 200, headers });
}

export function commentRoutes({ config, db, artifacts, comments, bodyIdleMs = BODY_IDLE_MS }: AppDeps): Hono {
  const writes = new Limiter(WRITES_PER_MINUTE, 60_000);
  const lists = new Map<string, number>();
  let allLists = 0;
  const oneList = exclusive();
  // Requests whose grant was checked, so that SitePing does not check it again.
  const grants = new WeakMap<Request, Grant>();
  // Before a comment is stored, or the expiry could delete the artifact in between.
  const touched = async <T>({ write, artifactId }: Grant, input: T): Promise<T> => {
    if (write) await artifacts.touch(artifactId);
    return input;
  };

  const handler = createSitepingHandler<Grant>({
    store: comments,
    allowedOrigins: ["null", config.publicUrl],
    maxBodyBytes: SMALL_BODY_BYTES,
    access: {
      authenticate: (request) => grants.get(request),
      authorize: ({ principal, action, projectName }) =>
        projectName === principal.artifactId &&
        (action === "list" || (principal.write && WRITES.has(action))),
      canReadAuthorEmail: () => false,
      canCommentAsTeam: () => false,
    },
    beforeCreate: async (input, { principal }) => ({
      ...(await touched(principal, input)),
      authorName: reviewerName(input.authorName),
      authorEmail: PLACEHOLDER_EMAIL,
      urlPattern: versionTag(principal.version),
      userAgent: "",
      // The widget sends one; more would only make every list bigger.
      annotations: input.annotations.slice(0, 1).map(safeAnchor),
      screenshotDataUrl: null,
      screenshotRegion: null,
      diagnostics: null,
    }),
    beforeComment: async (input, { principal }) => ({
      ...(await touched(principal, input)),
      authorName: reviewerName(input.authorName),
      authorEmail: PLACEHOLDER_EMAIL,
      authorRole: "client",
    }),
    presentFeedback: (feedback, { principal }) =>
      !feedback.urlPattern || feedback.urlPattern === versionTag(principal.version)
        ? feedback
        : { ...feedback, message: `[${feedback.urlPattern}] ${feedback.message}` },
    // SitePing would answer 500; thrown again, it reaches onError below.
    describeError: (error) => {
      if (isDiskFull(error) || isArtifactGone(error)) throw error;
      return undefined;
    },
    // Not called for a repeated reply.
    hooks: { onCommentCreated: ({ feedbackId }) => artifacts.reopen(feedbackId) },
  });

  // The preflight answer carries the CORS headers SitePing puts on every response to this origin.
  const refuse = (request: Request, status: number, error: string, extra: Record<string, string> = {}) => {
    const headers = new Headers(handler.OPTIONS(request).headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return Response.json({ error }, { status, headers });
  };

  const tooMany = (request: Request, seconds: number) =>
    refuse(request, 429, "Too many requests at once, try again shortly", {
      "Retry-After": String(seconds),
      "Access-Control-Expose-Headers": "X-Siteping-Protocol, Retry-After",
    });

  const grantOf = async (c: Context) => {
    const grant = verifyGrant(config.secret, c.req.header(GRANT_HEADER) ?? "");
    if (!grant || !(await artifacts.isCurrent(grant))) return null;
    grants.set(c.req.raw, grant);
    return grant;
  };

  const routes = new Hono();

  routes.onError((error, c) => {
    if (isDiskFull(error)) return refuse(c.req.raw, 507, diskFull(error).error);
    if (isArtifactGone(error)) return refuse(c.req.raw, 401, "Unauthorized");
    if (!c.req.raw.signal.aborted) console.error(requestLine(c), error);
    return refuse(c.req.raw, 500, "Internal server error");
  });

  // A client that stops reading would keep the whole response in memory.
  routes.use("/", async (c, next) => {
    await next();
    const { outgoing } = bindings(c);
    outgoing?.setTimeout(bodyIdleMs, () => outgoing.destroy());
  });

  routes.options("/", (c) => handler.OPTIONS(c.req.raw));

  routes.get("/", async (c) => {
    const grant = await grantOf(c);
    if (!grant) return handler.GET(c.req.raw);

    const { incoming, outgoing } = bindings(c);
    const id = grant.artifactId;
    if ((lists.get(id) ?? 0) >= MAX_LISTS_PER_ARTIFACT || allLists >= MAX_LISTS) return tooMany(c.req.raw, 1);
    lists.set(id, (lists.get(id) ?? 0) + 1);
    allLists++;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      allLists--;
      const left = (lists.get(id) ?? 0) - 1;
      if (left > 0) lists.set(id, left);
      else lists.delete(id);
    };
    if (incoming && outgoing) whenSentOrClosed(incoming.socket, outgoing, release);

    try {
      // Nothing is built for a client that has left meanwhile.
      const response = await oneList(async () =>
        incoming?.socket.destroyed ? c.body(null) : withTag(c.req.raw, await handler.GET(c.req.raw)),
      );
      if (response.status === 304) release();
      return response;
    } finally {
      // Without a Node server there is no connection to wait for.
      if (!outgoing) release();
    }
  });

  routes.on(["POST", "PATCH", "DELETE"], "/", async (c) => {
    const method = c.req.method as "POST" | "PATCH" | "DELETE";
    const grant = await grantOf(c);
    // SitePing would log each one from a foreign origin, and anyone can send them.
    if (!grant) return refuse(c.req.raw, 401, "Unauthorized");

    if (!writes.hit(grant.artifactId)) return tooMany(c.req.raw, writes.retryAfter(grant.artifactId));

    let bytes: Buffer | null;
    try {
      bytes = await readBody(failWhenIdle(c.req.raw.body ?? new Blob().stream(), bodyIdleMs));
    } catch (error) {
      if (!(error instanceof UploadError)) throw error;
      return refuse(c.req.raw, error.status, error.message);
    }
    if (!bytes) return refuse(c.req.raw, 413, "Request body too large");
    const payload = parseBody(bytes);
    if (!payload) return refuse(c.req.raw, 400, "Invalid JSON");
    const { value, json } = payload;

    if (method === "POST") {
      const problem = problemWith(value);
      if (problem) return refuse(c.req.raw, 400, problem);
      // A replay adds nothing, so it is answered at the limit too. Parallel writes may overshoot a little.
      const { clientId } = value;
      // SitePing refuses any other string itself; Prisma throws on a lone surrogate.
      const refused = typeof clientId === "string" && !CLIENT_ID.test(clientId);
      if (grant.write && !refused) {
        const { reviewers } = await artifacts.countComments(grant.artifactId);
        const atLimit = reviewers >= MAX_COMMENTS_PER_ARTIFACT;
        if (
          (atLimit || !(await hasSpaceForComment(db))) &&
          !(
            typeof clientId === "string" &&
            (await artifacts.hasClientId(grant.artifactId, clientId, Object.hasOwn(value, "feedbackId")))
          )
        ) {
          if (!atLimit) throw new DiskAlmostFull();
          const limit = `This page has reached its limit of ${MAX_COMMENTS_PER_ARTIFACT} comments`;
          return refuse(c.req.raw, 409, limit);
        }
      }
    }

    const headers = new Headers(c.req.raw.headers);
    // It belongs to the body as it arrived.
    headers.delete("content-length");
    const request = new Request(c.req.url, { method, headers, body: json });
    grants.set(request, grant);
    return handler[method](request);
  });

  return routes;
}
