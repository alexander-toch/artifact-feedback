import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { finished, Readable } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import { isStoreNotFound } from "@siteping/adapter-prisma";
import type { FeedbackStatus } from "@siteping/server";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "./app.ts";
import {
  type ArtifactSummary,
  FEEDBACK_PER_PAGE,
  type FeedbackRow,
  isFeedbackFilter,
  NotFound,
  Outdated,
  type ReplyRow,
  type StoredFile,
} from "./artifacts.ts";
import { exclusive } from "./exclusive.ts";
import {
  cleanName,
  MAX_COMMENT,
  MAX_COMMENTS_PER_ARTIFACT,
  MAX_NAME,
  PLACEHOLDER_EMAIL,
  plainText,
} from "./shared.ts";
import { findWarnings, packTar, parseUpload, UploadError } from "./upload.ts";

type Published = { slug: string; url: string; version: number; warnings: string[] };
type Listed = {
  slug: string;
  url: string;
  title: string;
  latest: number;
  openComments: number;
  createdAt: string;
  expiresAt: string | null;
};
type Reply = { id: string; author: string; team: boolean; message: string; createdAt: string };
type FeedbackItem = {
  id: string;
  status: FeedbackStatus;
  type: string;
  version: number;
  page: string;
  author: string;
  message: string;
  element: { selector: string; tag: string; text: string; anchor: string | null } | null;
  replies: Reply[];
  createdAt: string;
};
type FeedbackPage = { items: FeedbackItem[]; total: number; nextPage: number | null };

const DAY_MS = 86_400_000;
const MAX_TITLE = 200;
const MAX_DAYS = 3650;
const TITLE_SEARCH_BYTES = 64 * 1024;
const POSITIVE = /^[1-9]\d*$/;
// Up to seven digits, because the offset has to fit into 32 bits.
const PAGE = /^[1-9]\d{0,6}$/;
const MAX_DRAIN_BYTES = 256 * 1024 * 1024;
const BODY_IDLE_MS = 30_000;
const SMALL_BODY_BYTES = 64 * 1024;
const PATCH_HELP = `Send a JSON object with title (1 to ${MAX_TITLE} characters) and/or expireAfterDays (0 to ${MAX_DAYS}, or null)`;
const REPLY_HELP = `Send a JSON object with message (1 to ${MAX_COMMENT} characters) and optionally author (at most ${MAX_NAME} characters)`;
const STATUSES: FeedbackStatus[] = ["open", "in_progress", "resolved", "wont_fix"];
const STATUS_HELP = `Send a JSON object with status: ${STATUSES.join(", ")}`;

const smallBody = bodyLimit({
  maxSize: SMALL_BODY_BYTES,
  onError: (c) => c.json({ error: "The body is larger than 64 KB" }, 413),
});

const digest = (value: string) => createHash("sha256").update(value).digest();

// Cs: lone surrogates, which make the database query fail.
const cleanTitle = (title: string) => title.replace(/[\p{Cc}\p{Cs}]/gu, "").trim();

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"' };

const decodeEntities = (text: string) =>
  text.replace(/&(?:(amp|lt|gt|quot)|#(\d+)|#x([\da-f]+));/gi, (entity, name, decimal, hex) => {
    if (name) return NAMED[name.toLowerCase()];
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });

function htmlTitle(files: StoredFile[]): string {
  const index = files.find((file) => file.path === "index.html");
  const head = new TextDecoder().decode(index?.data.subarray(0, TITLE_SEARCH_BYTES));
  // Two searches, because one lazy match over the whole tag is quadratic on unclosed titles.
  const open = /<title(?:\s[^<>]*)?>/i.exec(head);
  if (!open) return "";
  const rest = head.slice(open.index + open[0].length);
  const end = rest.search(/<\/title[\s/>]/i);
  if (end < 0) return "";
  const title = cleanTitle(decodeEntities(rest.slice(0, end)).replace(/\s+/g, " "));
  return Array.from(title).slice(0, MAX_TITLE).join("").trim();
}

// The clock runs only while a chunk is awaited, so a slow consumer does not count against the client.
export function failWhenIdle(body: ReadableStream<Uint8Array>, idleMs: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let idle: NodeJS.Timeout | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const message = `No data arrived for ${idleMs / 1000} seconds`;
        idle = setTimeout(() => controller.error(new UploadError(408, message)), idleMs);
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } finally {
          clearTimeout(idle);
        }
      },
      cancel: () => clearTimeout(idle),
    },
    { highWaterMark: 0 },
  );
}

function discard(incoming: HttpBindings["incoming"], idleMs: number): Promise<void> {
  return new Promise((resolve) => {
    let size = 0;
    const end = () => {
      clearTimeout(idle);
      resolve();
    };
    const idle = setTimeout(end, idleMs);
    // Also called for a client that is already gone.
    finished(incoming, end);
    // The web stream adapter's listener copies every chunk and pauses after it.
    incoming.removeAllListeners("data");
    incoming.on("data", (chunk: Buffer) => {
      idle.refresh();
      size += chunk.length;
      if (size > MAX_DRAIN_BYTES) end();
    });
    incoming.resume();
  });
}

// Null unless the body is a JSON object with at least one of these keys and no other.
async function readObject(c: Context, keys: string[]): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const sent = Object.keys(body);
  return sent.length > 0 && sent.every((key) => keys.includes(key))
    ? (body as Record<string, unknown>)
    : null;
}

async function readPatch(c: Context): Promise<{ title?: string; expireAfterDays?: number | null } | null> {
  const body = await readObject(c, ["title", "expireAfterDays"]);
  if (!body) return null;
  const { title, expireAfterDays } = body;
  const patch: { title?: string; expireAfterDays?: number | null } = {};
  if (title !== undefined) {
    if (typeof title !== "string") return null;
    patch.title = cleanTitle(title);
    if (!patch.title || [...patch.title].length > MAX_TITLE) return null;
  }
  if (expireAfterDays !== undefined) {
    const days = expireAfterDays as number;
    if (days !== null && !(Number.isInteger(days) && days >= 0 && days <= MAX_DAYS)) return null;
    patch.expireAfterDays = days;
  }
  return patch;
}

async function readReply(c: Context): Promise<{ author: string; message: string } | null> {
  const { author = "", message } = (await readObject(c, ["author", "message"])) ?? {};
  if (typeof author !== "string" || typeof message !== "string") return null;
  const text = plainText(message).trim();
  if (!text || text.length > MAX_COMMENT || [...author.trim()].length > MAX_NAME) return null;
  return { author: cleanName(author) || "Team", message: text };
}

const toReply = ({ id, authorName, authorRole, body, createdAt }: ReplyRow): Reply => ({
  id,
  author: authorName,
  team: authorRole === "team",
  message: body,
  createdAt: createdAt.toISOString(),
});

function toItem(row: FeedbackRow): FeedbackItem {
  const element = row.annotations[0];
  return {
    id: row.id,
    status: row.status as FeedbackStatus,
    type: row.type,
    // The reviewer API stores the version as v3.
    version: Number(row.urlPattern?.slice(1)),
    page: row.url,
    author: row.authorName,
    message: row.message,
    element: element
      ? {
          selector: element.cssSelector,
          tag: element.elementTag,
          text: element.textSnippet,
          anchor: element.anchorKey,
        }
      : null,
    replies: (row.comments ?? []).map(toReply),
    createdAt: row.createdAt.toISOString(),
  };
}

const fileName = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\w.-]+/g, "-")
    .slice(0, 80)
    .replace(/^[.-]+|(?<![.-])[.-]+$/g, "") || "artifact";

export function apiRoutes({ config, artifacts, comments, bodyIdleMs = BODY_IDLE_MS }: AppDeps): Hono {
  const api = new Hono();
  const token = digest(config.publishToken);
  // SitePing types replies as optional, for stores without a table for them.
  const threads = comments as Required<typeof comments>;
  // One upload can take about 150 MB, so the next one is not read until this one is stored.
  const oneUpload = exclusive();
  // One at a time, or the buffers of many refused uploads pile up faster than they are collected.
  const oneDiscard = exclusive();

  // Clients that send everything before they read get a broken pipe, not the answer, if the rest stays unread.
  const readRefusedBody: MiddlewareHandler = async (c, next) => {
    await next();
    const incoming = (c.env as Partial<HttpBindings> | undefined)?.incoming;
    // After a 408 the client has stopped sending, so there is nothing to wait for.
    if (c.res.status < 400 || c.res.status === 408 || !incoming || incoming.readableEnded) return;
    const drain = () => discard(incoming, bodyIdleMs);
    // A body that has arrived, or is small, costs no more memory than its connection already holds.
    const small = incoming.complete || Number(incoming.headers["content-length"]) <= SMALL_BODY_BYTES;
    await (small ? drain() : oneDiscard(drain));
  };

  const link = (slug: string) => `${config.publicUrl}/a/${slug}`;

  const listed = (artifact: ArtifactSummary): Listed => {
    const { slug, title, latest, openComments, createdAt, lastActivityAt } = artifact;
    const days = artifact.expireAfterDays ?? config.expireAfterDays;
    return {
      slug,
      url: link(slug),
      title,
      latest,
      openComments,
      createdAt: createdAt.toISOString(),
      expiresAt: days ? new Date(lastActivityAt.getTime() + days * DAY_MS).toISOString() : null,
    };
  };

  const upload = (c: Context, store: (files: StoredFile[]) => Promise<Omit<Published, "url" | "warnings">>) =>
    oneUpload(async (): Promise<Published> => {
      // Whoever gave up while waiting will retry, so storing now would publish twice.
      if (c.req.raw.signal.aborted) throw new Error("The client gave up while waiting");
      const files = await parseUpload(
        c.req.header("content-type") ?? "",
        failWhenIdle(c.req.raw.body ?? new Blob().stream(), bodyIdleMs),
        config.maxUploadBytes,
      );
      const { slug, version } = await store(files);
      return { slug, url: link(slug), version, warnings: findWarnings(files) };
    });

  api.use("*", async (c, next) => {
    const sent = /^bearer +(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    if (!sent || !timingSafeEqual(digest(sent), token)) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json({ error: "Send the publish token as: Authorization: Bearer <token>" }, 401);
    }
    await next();
  });

  api.onError((error, c) => {
    if (error instanceof NotFound || isStoreNotFound(error)) return c.json({ error: "Not found" }, 404);
    if (error instanceof Outdated) return c.json({ error: error.message, latest: error.latest }, 409);
    if (error instanceof UploadError) return c.json({ error: error.message }, error.status);
    if (!c.req.raw.signal.aborted) console.error(error);
    return c.json({ error: "Internal server error" }, 500);
  });

  api.post("/artifacts", readRefusedBody, async (c) => {
    const given = cleanTitle(c.req.query("title") ?? "");
    if ([...given].length > MAX_TITLE) {
      return c.json({ error: `title must be at most ${MAX_TITLE} characters` }, 400);
    }
    const published = await upload(c, (files) =>
      artifacts.create(given || htmlTitle(files) || "Untitled", files),
    );
    return c.json(published, 201);
  });

  api.get("/artifacts", async (c) => c.json((await artifacts.list()).map(listed)));

  api.post("/artifacts/:slug/versions", readRefusedBody, async (c) => {
    const slug = c.req.param("slug");
    const base = c.req.query("base");
    const force = c.req.query("force") === "true";
    if (base === undefined ? !force : !POSITIVE.test(base)) {
      return c.json({ error: "Send base=<the version your change started from>, or force=true" }, 400);
    }
    const published = await upload(c, async (files) => ({
      slug,
      ...(await artifacts.publish(slug, files, { base: Number(base), force })),
    }));
    return c.json(published, 201);
  });

  api.get("/artifacts/:slug/versions/:n", async (c) => {
    const artifact = await artifacts.get(c.req.param("slug"));
    const n = c.req.param("n");
    const number = n === "latest" ? artifact.latest : POSITIVE.test(n) ? Number(n) : 0;
    if (!artifact.versions.some((version) => version.number === number)) throw new NotFound();

    const files = await artifacts.files(artifact.id, number);
    // Empty when the artifact was deleted after get().
    if (files.length === 0) throw new NotFound();
    const single = files.length === 1 && files[0].path === "index.html";
    const name = `${fileName(artifact.title)}-v${number}.${single ? "html" : "tar.gz"}`;
    c.header("Content-Type", single ? files[0].contentType : "application/gzip");
    c.header("Content-Disposition", `attachment; filename="${name}"`);
    c.header("X-Artifact-Version", String(number));
    if (!single)
      return c.body(
        packTar(files, (file) => artifacts.read(file)) as ReadableStream<Uint8Array<ArrayBuffer>>,
      );
    c.header("Content-Length", String(files[0].size));
    const source = Readable.from(artifacts.read(files[0]), { objectMode: false });
    return c.body(Readable.toWeb(source) as ReadableStream<Uint8Array<ArrayBuffer>>);
  });

  api.patch("/artifacts/:slug", smallBody, async (c) => {
    const slug = c.req.param("slug");
    const patch = await readPatch(c);
    if (!patch) return c.json({ error: PATCH_HELP }, 400);
    await artifacts.update(slug, patch);
    return c.json(listed(await artifacts.get(slug)));
  });

  api.post("/artifacts/:slug/link", async (c) => {
    const slug = await artifacts.replaceSlug(c.req.param("slug"));
    return c.json({ slug, url: link(slug) });
  });

  api.delete("/artifacts/:slug", async (c) => {
    await artifacts.delete(c.req.param("slug"));
    return c.body(null, 204);
  });

  api.get("/artifacts/:slug/feedback", async (c) => {
    const status = c.req.query("status") ?? "open";
    if (!isFeedbackFilter(status)) return c.json({ error: "status must be open, closed or all" }, 400);
    const sent = c.req.query("page") ?? "1";
    if (!PAGE.test(sent)) return c.json({ error: "page must be a whole number from 1" }, 400);
    const page = Number(sent);
    const { rows, total } = await artifacts.feedback(c.req.param("slug"), status, page);
    const nextPage = page * FEEDBACK_PER_PAGE < total ? page + 1 : null;
    return c.json({ items: rows.map(toItem), total, nextPage } satisfies FeedbackPage);
  });

  api.post("/feedback/:id/replies", smallBody, async (c) => {
    const id = c.req.param("id");
    const reply = await readReply(c);
    if (!reply) return c.json({ error: REPLY_HELP }, 400);
    const artifactId = await artifacts.artifactOf(id);
    if ((await artifacts.countComments(artifactId)).team >= MAX_COMMENTS_PER_ARTIFACT) {
      const error = `This artifact has reached its limit of ${MAX_COMMENTS_PER_ARTIFACT} team replies`;
      return c.json({ error }, 409);
    }
    const stored = await threads.addComment(id, {
      body: reply.message,
      authorName: reply.author,
      authorEmail: PLACEHOLDER_EMAIL,
      authorRole: "team",
      clientId: randomUUID(),
    });
    await artifacts.touch(artifactId);
    return c.json(toReply(stored), 201);
  });

  api.patch("/feedback/:id", smallBody, async (c) => {
    const sent = (await readObject(c, ["status"]))?.status;
    const status = STATUSES.find((known) => known === sent);
    if (!status) return c.json({ error: STATUS_HELP }, 400);
    const update =
      status === "resolved" || status === "wont_fix"
        ? { status, resolvedAt: new Date() }
        : { status, resolvedAt: null };
    return c.json(toItem(await comments.updateFeedback(c.req.param("id"), update)));
  });

  api.delete("/feedback/:id", async (c) => {
    await comments.deleteFeedback(c.req.param("id"));
    return c.body(null, 204);
  });

  api.delete("/feedback/:id/replies/:replyId", async (c) => {
    await threads.deleteComment(c.req.param("id"), c.req.param("replyId"));
    return c.body(null, 204);
  });

  return api;
}
