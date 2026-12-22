import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { finished } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import { createSitepingHandler } from "@siteping/server";
import { type Context, Hono } from "hono";
import { failWhenIdle } from "./api.ts";
import type { AppDeps } from "./app.ts";
import { matches } from "./content.ts";
import { exclusive } from "./exclusive.ts";
import { Limiter } from "./limiter.ts";
import { cleanName, GRANT_HEADER, MAX_COMMENT, MAX_URL, PLACEHOLDER_EMAIL } from "./shared.ts";
import { type Grant, verifyGrant } from "./tokens.ts";
import { UploadError } from "./upload.ts";

// Comments and replies of one artifact, which bounds the memory a list request can take.
export const MAX_COMMENTS_PER_ARTIFACT = 1000;
// Unfinished list responses, which are what a client that does not read keeps in memory.
const MAX_LISTS_PER_ARTIFACT = 4;
const MAX_LISTS = 8;
const MAX_BODY_BYTES = 64 * 1024;
// A path, not another host: no second slash or backslash, nothing a browser would drop before reading it.
const PAGE_PATH = /^\/(?![/\\])\P{Cc}*$/u;
// SitePing's own pattern.
const CLIENT_ID = /^[a-zA-Z0-9_-]+$/;
const WRITES_PER_MINUTE = 60;
const BODY_IDLE_MS = 30_000;
// Allowed for a write grant only; anything not named here is refused, the delete actions included.
const WRITES = new Set(["create", "update", "createComment"]);

const reviewerName = (name: string) => cleanName(name) || "Guest";

// Null when the body is over the limit.
async function readBody(body: ReadableStream<Uint8Array>): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Control characters take six bytes each in a response and mean nothing in a comment.
const plainText = (text: string) => text.replaceAll("\r\n", "\n").replace(/[^\P{Cc}\t\n]/gu, "");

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

// The socket too: before Node 24 a response queued behind another one never closes with the connection.
export function whenSentOrClosed(socket: Socket, response: ServerResponse, done: () => void): void {
  if (socket.destroyed) {
    done();
    return;
  }
  let ended = false;
  const end = () => {
    // off() does not stop a close that is already being emitted from calling this again.
    if (ended) return;
    ended = true;
    socket.off("close", end);
    socket.setMaxListeners(socket.getMaxListeners() - 1);
    stop();
    done();
  };
  const stop = finished(response, end);
  socket.setMaxListeners(socket.getMaxListeners() + 1);
  socket.once("close", end);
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

const bindings = (c: Context) => (c.env ?? {}) as Partial<HttpBindings>;

export function commentRoutes({ config, artifacts, comments, bodyIdleMs = BODY_IDLE_MS }: AppDeps): Hono {
  const writes = new Limiter(WRITES_PER_MINUTE, 60_000);
  const lists = new Map<string, number>();
  let allLists = 0;
  const oneList = exclusive();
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
      // The widget sends one; more would only make every list bigger.
      annotations: input.annotations.slice(0, 1),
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

  const tooMany = (request: Request, seconds: number) =>
    refuse(request, 429, "Too many requests at once, try again shortly", {
      "Retry-After": String(seconds),
      "Access-Control-Expose-Headers": "X-Siteping-Protocol, Retry-After",
    });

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
    // Without a grant the body stays unread and SitePing answers 401.
    if (!grant) return handler[method](c.req.raw);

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
      if (
        grant.write &&
        !refused &&
        (await artifacts.countComments(grant.artifactId)) >= MAX_COMMENTS_PER_ARTIFACT &&
        !(
          typeof clientId === "string" &&
          (await artifacts.hasClientId(grant.artifactId, clientId, Object.hasOwn(value, "feedbackId")))
        )
      ) {
        const limit = `This page has reached its limit of ${MAX_COMMENTS_PER_ARTIFACT} comments`;
        return refuse(c.req.raw, 409, limit);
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
