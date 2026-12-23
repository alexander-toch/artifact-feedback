import { createHash, randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { Db } from "./db.ts";
import { exclusive } from "./exclusive.ts";
import type { Expirable } from "./expiry.ts";
import { type Grant, slugHash } from "./tokens.ts";

export type StoredFile = { path: string; contentType: string; data: Uint8Array };
export type FileInfo = { path: string; contentType: string; hash: string; size: number };

export type ArtifactSummary = {
  id: string;
  slug: string;
  title: string;
  latest: number;
  openComments: number;
  expireAfterDays: number | null;
  lastActivityAt: Date;
  createdAt: Date;
};

export type FeedbackRow = {
  id: string;
  status: string;
  type: string;
  url: string;
  urlPattern: string | null;
  authorName: string;
  message: string;
  annotations: { cssSelector: string; elementTag: string; textSnippet: string; anchorKey: string | null }[];
  comments?: ReplyRow[];
  createdAt: Date;
};
export type ReplyRow = { id: string; authorName: string; authorRole: string; body: string; createdAt: Date };

export const FEEDBACK_PER_PAGE = 100;
export const CHUNK_BYTES = 256 * 1024;
// Prisma cannot split a groupBy over more than 999 values on SQLite.
const SWEEP_PAGE = 500;
// The most rows of content that one hold of the lock deletes.
const SWEEP_BATCH = 16;

export class NotFound extends Error {
  override name = "NotFound";
}

export class Outdated extends Error {
  override name = "Outdated";
  latest: number;
  constructor(latest: number) {
    super(`The latest version is ${latest}`);
    this.latest = latest;
  }
}

const OPEN = { status: { in: ["open", "in_progress"] } };
const FILTERS = { open: OPEN, closed: { status: { in: ["resolved", "wont_fix"] } }, all: {} };
export type FeedbackFilter = keyof typeof FILTERS;
export const isFeedbackFilter = (value: string): value is FeedbackFilter => Object.hasOwn(FILTERS, value);

const OLDEST_FIRST = [{ createdAt: "asc" as const }, { id: "asc" as const }];
const FEEDBACK = {
  id: true,
  status: true,
  type: true,
  url: true,
  urlPattern: true,
  authorName: true,
  message: true,
  annotations: {
    select: { cssSelector: true, elementTag: true, textSnippet: true, anchorKey: true },
    orderBy: OLDEST_FIRST,
  },
  comments: {
    select: { id: true, authorName: true, authorRole: true, body: true, createdAt: true },
    orderBy: OLDEST_FIRST,
  },
  createdAt: true,
};
const FILE = { path: true, contentType: true, blob: true };

// SQLite calls are synchronous, so a loop over them blocks every other request unless it yields.
export const yieldToOthers = () => setImmediate();

const without = (keys: string[], found: string[]) => {
  const present = new Set(found);
  return keys.filter((key) => !present.has(key));
};

const logCleanupFailure = (error: unknown) =>
  console.error("Could not remove the content of a failed upload", error);

const newSlug = () => randomBytes(16).toString("base64url");

const toFileInfo = (row: { path: string; contentType: string; blob: { hash: string; size: number } }) => ({
  path: row.path,
  contentType: row.contentType,
  hash: row.blob.hash,
  size: row.blob.size,
});

export class Artifacts {
  #db: Db;
  #exclusive = exclusive();

  constructor(db: Db) {
    this.#db = db;
  }

  create(title: string, files: StoredFile[]): Promise<{ id: string; slug: string; version: 1 }> {
    return this.#exclusive(() =>
      this.#removingOnFailure(async () => {
        const rows = await this.#store(files);
        const { id, slug } = await this.#db.artifact.create({
          data: {
            slug: newSlug(),
            title,
            versions: { create: { number: 1, files: { createMany: { data: rows } } } },
          },
        });
        return { id, slug, version: 1 as const };
      }),
    );
  }

  publish(
    slug: string,
    files: StoredFile[],
    opts: { base: number; force: boolean },
  ): Promise<{ version: number }> {
    return this.#exclusive(async () => {
      const id = await this.#id(slug);
      const latest = await this.#latest(id);
      if (!opts.force && opts.base !== latest) throw new Outdated(latest);

      return this.#removingOnFailure(async () => {
        const rows = await this.#store(files);
        const version = latest + 1;
        try {
          await this.#db.$transaction([
            this.#db.version.create({
              data: { artifactId: id, number: version, files: { createMany: { data: rows } } },
            }),
            this.#touch(id, new Date()),
          ]);
        } catch (error) {
          const now = await this.#latest(id);
          if (now > latest) throw new Outdated(now);
          throw error;
        }
        return { version };
      });
    });
  }

  async list(): Promise<ArtifactSummary[]> {
    const [artifacts, versions, comments] = await Promise.all([
      this.#db.artifact.findMany({ orderBy: { lastActivityAt: "desc" } }),
      this.#db.version.groupBy({ by: "artifactId", _max: { number: true } }),
      this.#db.sitepingFeedback.groupBy({ by: "projectName", where: OPEN, _count: true }),
    ]);
    const latest = new Map(versions.map((v) => [v.artifactId, v._max.number]));
    const open = new Map(comments.map((c) => [c.projectName, c._count]));
    return artifacts.flatMap((artifact) => {
      const number = latest.get(artifact.id);
      return number ? [{ ...artifact, latest: number, openComments: open.get(artifact.id) ?? 0 }] : [];
    });
  }

  async get(slug: string): Promise<ArtifactSummary & { versions: { number: number; createdAt: Date }[] }> {
    const artifact = await this.#db.artifact.findUnique({
      where: { slug },
      include: { versions: { select: { number: true, createdAt: true }, orderBy: { number: "asc" } } },
    });
    const latest = artifact?.versions.at(-1)?.number;
    if (!artifact || !latest) throw new NotFound();
    const openComments = await this.#db.sitepingFeedback.count({
      where: { projectName: artifact.id, ...OPEN },
    });
    return { ...artifact, latest, openComments };
  }

  async update(slug: string, patch: { title?: string; expireAfterDays?: number | null }): Promise<void> {
    const { title, expireAfterDays } = patch;
    const { count } = await this.#db.artifact.updateMany({
      where: { slug },
      data: { title, expireAfterDays },
    });
    // An empty patch also counts 0, so look the slug up before reporting it as unknown.
    if (count === 0) await this.#id(slug);
  }

  async replaceSlug(slug: string): Promise<string> {
    const next = newSlug();
    const { count } = await this.#db.artifact.updateMany({ where: { slug }, data: { slug: next } });
    if (count === 0) throw new NotFound();
    return next;
  }

  delete(slug: string): Promise<void> {
    return this.#exclusive(async () => {
      const artifact = await this.#db.artifact.findUnique({ where: { slug }, select: { id: true } });
      if (artifact) {
        await this.#db.$transaction([
          this.#db.sitepingFeedback.deleteMany({ where: { projectName: artifact.id } }),
          this.#db.artifact.deleteMany({ where: { id: artifact.id } }),
        ]);
      }
      // Also for an unknown slug: a crash may have removed the artifact but not its content.
      await this.#removeUnusedContent();
      if (!artifact) throw new NotFound();
    });
  }

  // Checked in the deleting transaction, which no comment or publish can slip into.
  deleteIf(slug: string, due: (artifact: Expirable) => boolean): Promise<Expirable | null> {
    return this.#exclusive(async () => {
      const deleted = await this.#db.$transaction(
        async (tx) => {
          const artifact = await tx.artifact.findUnique({ where: { slug } });
          if (!artifact || !due(artifact)) return null;
          // A comment or reply is stored before its touch runs.
          const [{ at }] = await tx.$queryRaw<[{ at: string | null }]>`
            SELECT MAX(at) AS at FROM (
              SELECT createdAt AS at FROM SitepingFeedback WHERE projectName = ${artifact.id}
              UNION ALL
              SELECT c.createdAt FROM SitepingFeedback f JOIN SitepingComment c ON c.feedbackId = f.id
              WHERE f.projectName = ${artifact.id})`;
          if (at && !due({ ...artifact, lastActivityAt: new Date(at) })) return null;
          await tx.sitepingFeedback.deleteMany({ where: { projectName: artifact.id } });
          await tx.artifact.delete({ where: { id: artifact.id } });
          return artifact;
        },
        // Many versions of many files take longer than Prisma's 5 seconds.
        { timeout: 60_000 },
      );
      // The artifact is gone either way, and the sweep of the next start removes what stays behind.
      if (deleted) {
        await this.#removeUnusedContent().catch((error) =>
          console.error("Could not remove the content of a deleted artifact", error),
        );
      }
      return deleted;
    });
  }

  // Removes what a crash left behind. It reads index keys only and deletes in small batches.
  async sweep(signal?: AbortSignal): Promise<{ content: number; chunks: number; comments: number }> {
    const content = await this.#sweepKeys(
      signal,
      async (after) => {
        const page = await this.#db.blob.findMany({
          where: { hash: { gt: after } },
          select: { hash: true },
          orderBy: { hash: "asc" },
          take: SWEEP_PAGE,
        });
        return page.map((blob) => blob.hash);
      },
      async (hashes) => {
        const used = await this.#db.versionFile.groupBy({
          by: "blobHash",
          where: { blobHash: { in: hashes } },
        });
        return without(
          hashes,
          used.map((file) => file.blobHash),
        );
      },
      async (hashes) => (await this.#db.blob.deleteMany({ where: { hash: { in: hashes } } })).count,
    );
    // After the Blob rows, so that this takes the content of the removed ones too.
    const chunks = await this.#sweepKeys(
      signal,
      async (after) => {
        const page = await this.#db.blobChunk.groupBy({
          by: "hash",
          where: { hash: { gt: after } },
          orderBy: { hash: "asc" },
          take: SWEEP_PAGE,
        });
        return page.map((chunk) => chunk.hash);
      },
      async (hashes) => {
        const stored = await this.#db.blob.findMany({
          where: { hash: { in: hashes } },
          select: { hash: true },
        });
        return without(
          hashes,
          stored.map((blob) => blob.hash),
        );
      },
      (hashes) => this.#deleteSomeChunks(hashes),
    );
    const comments = await this.#sweepKeys(
      signal,
      async (after) => {
        const page = await this.#db.sitepingFeedback.groupBy({
          by: "projectName",
          where: { projectName: { gt: after } },
          orderBy: { projectName: "asc" },
          take: SWEEP_PAGE,
        });
        return page.map((feedback) => feedback.projectName);
      },
      async (names) => {
        const found = await this.#db.artifact.findMany({
          where: { id: { in: names } },
          select: { id: true },
        });
        return without(
          names,
          found.map((artifact) => artifact.id),
        );
      },
      async (names) =>
        (await this.#db.sitepingFeedback.deleteMany({ where: { projectName: { in: names } } })).count,
    );
    return { content, chunks, comments };
  }

  // Looks without the lock, then checks each batch again under it, as an upload may have run since.
  async #sweepKeys(
    signal: AbortSignal | undefined,
    page: (after: string) => Promise<string[]>,
    orphaned: (keys: string[]) => Promise<string[]>,
    remove: (keys: string[]) => Promise<number>,
  ): Promise<number> {
    let removed = 0;
    for (let after = ""; !signal?.aborted; ) {
      await yieldToOthers();
      const keys = await page(after);
      if (keys.length === 0) break;
      after = keys[keys.length - 1];
      const found = await orphaned(keys);
      for (let i = 0; i < found.length && !signal?.aborted; i += SWEEP_BATCH) {
        let count: number;
        // A full batch may have left rows behind, since one call deletes a limited number of them.
        do {
          await yieldToOthers();
          count = await this.#exclusive(async () => remove(await orphaned(found.slice(i, i + SWEEP_BATCH))));
          removed += count;
        } while (count >= SWEEP_BATCH && !signal?.aborted);
      }
    }
    return removed;
  }

  // One statement per chunk, as freeing a large row can take a while on a slow disk.
  async #deleteSomeChunks(hashes: string[]): Promise<number> {
    const chunks = await this.#db.blobChunk.findMany({
      where: { hash: { in: hashes } },
      select: { hash: true, index: true },
      take: SWEEP_BATCH,
    });
    for (const chunk of chunks) {
      await yieldToOthers();
      await this.#db.blobChunk.deleteMany({ where: chunk });
    }
    return chunks.length;
  }

  async isCurrent(grant: Pick<Grant, "artifactId" | "slugHash">): Promise<boolean> {
    const where = { id: grant.artifactId };
    const artifact = await this.#db.artifact.findUnique({ where, select: { slug: true } });
    return artifact !== null && slugHash(artifact.slug) === grant.slugHash;
  }

  async file(id: string, version: number, path: string): Promise<FileInfo | null> {
    const row = await this.#db.versionFile.findUnique({
      where: { artifactId_number_path: { artifactId: id, number: version, path } },
      select: FILE,
    });
    return row && toFileInfo(row);
  }

  async files(id: string, version: number): Promise<FileInfo[]> {
    const rows = await this.#db.versionFile.findMany({
      where: { artifactId: id, number: version },
      select: FILE,
      orderBy: { path: "asc" },
    });
    return rows.map(toFileInfo);
  }

  async *read(file: FileInfo, start = 0, end = file.size - 1): AsyncGenerator<Uint8Array> {
    const stop = Math.min(end + 1, file.size);
    for (let index = Math.floor(start / CHUNK_BYTES); index * CHUNK_BYTES < stop; index++) {
      await yieldToOthers();
      const chunk = await this.#db.blobChunk.findUnique({
        where: { hash_index: { hash: file.hash, index } },
        select: { data: true },
      });
      if (!chunk) throw new Error(`Content ${file.hash} is missing chunk ${index}`);
      const offset = index * CHUNK_BYTES;
      const data = Buffer.from(chunk.data, "base64");
      if (data.length !== Math.min(CHUNK_BYTES, file.size - offset)) {
        throw new Error(`Content ${file.hash} has a damaged chunk ${index}`);
      }
      yield data.subarray(Math.max(start - offset, 0), stop - offset);
    }
  }

  // SitePing's store lists the newest first only.
  async feedback(
    slug: string,
    filter: FeedbackFilter,
    page: number,
  ): Promise<{ rows: FeedbackRow[]; total: number }> {
    const where = { projectName: await this.#id(slug), ...FILTERS[filter] };
    const [rows, total] = await Promise.all([
      this.#db.sitepingFeedback.findMany({
        where,
        select: FEEDBACK,
        orderBy: OLDEST_FIRST,
        skip: (page - 1) * FEEDBACK_PER_PAGE,
        take: FEEDBACK_PER_PAGE,
      }),
      this.#db.sitepingFeedback.count({ where }),
    ]);
    return { rows, total };
  }

  async artifactOf(feedbackId: string): Promise<string> {
    const row = await this.#db.sitepingFeedback.findUnique({
      where: { id: feedbackId },
      select: { projectName: true },
    });
    if (!row) throw new NotFound();
    return row.projectName;
  }

  // Replies by reviewers count together with their comments.
  async countComments(id: string): Promise<{ reviewers: number; team: number }> {
    const [{ comments, replies, team }] = await this.#db.$queryRaw<
      [{ comments: bigint; replies: bigint; team: bigint }]
    >`
      SELECT (SELECT COUNT(*) FROM SitepingFeedback WHERE projectName = ${id}) AS comments,
        COUNT(*) AS replies, COUNT(CASE WHEN c.authorRole = 'team' THEN 1 END) AS team
      FROM SitepingComment c JOIN SitepingFeedback f ON f.id = c.feedbackId WHERE f.projectName = ${id}`;
    return { reviewers: Number(comments) + Number(replies) - Number(team), team: Number(team) };
  }

  async hasClientId(id: string, clientId: string, reply: boolean): Promise<boolean> {
    const found = reply
      ? await this.#db.sitepingComment.count({ where: { clientId, feedback: { projectName: id } } })
      : await this.#db.sitepingFeedback.count({ where: { clientId, projectName: id } });
    return found > 0;
  }

  async touch(id: string, at = new Date()): Promise<void> {
    await this.#touch(id, at);
  }

  #touch(id: string, at: Date) {
    return this.#db.artifact.updateMany({
      where: { id, lastActivityAt: { lt: at } },
      data: { lastActivityAt: at },
    });
  }

  async #id(slug: string): Promise<string> {
    const artifact = await this.#db.artifact.findUnique({ where: { slug }, select: { id: true } });
    if (!artifact) throw new NotFound();
    return artifact.id;
  }

  async #latest(id: string): Promise<number> {
    const { _max } = await this.#db.version.aggregate({
      where: { artifactId: id },
      _max: { number: true },
    });
    return _max.number ?? 0;
  }

  // What a failed upload stored goes at once, not only with the sweep of the next start.
  async #removingOnFailure<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      await this.#removeUnusedContent().catch(logCleanupFailure);
      throw error;
    }
  }

  async #store(files: StoredFile[]) {
    const rows = [];
    for (const { path, contentType, data } of files) {
      await yieldToOthers();
      const hash = createHash("sha256").update(data).digest("hex");
      rows.push({ path, contentType, blobHash: hash });
      if (await this.#db.blob.findUnique({ where: { hash } })) continue;

      await this.#db.blobChunk.deleteMany({ where: { hash } });
      try {
        for (let index = 0; index * CHUNK_BYTES < data.length; index++) {
          await yieldToOthers();
          const { buffer, byteOffset, byteLength } = data.subarray(
            index * CHUNK_BYTES,
            (index + 1) * CHUNK_BYTES,
          );
          const base64 = Buffer.from(buffer, byteOffset, byteLength).toString("base64");
          await this.#db.blobChunk.createMany({ data: { hash, index, data: base64 } });
        }
        await this.#db.blob.create({ data: { hash, size: data.length } });
      } catch (error) {
        await this.#db.blobChunk.deleteMany({ where: { hash } }).catch(logCleanupFailure);
        throw error;
      }
    }
    return rows;
  }

  async #removeUnusedContent(): Promise<void> {
    const unused = await this.#db.blob.findMany({
      where: { files: { none: {} } },
      select: { hash: true },
    });
    for (const { hash } of unused) {
      await yieldToOthers();
      await this.#db.$transaction([
        this.#db.blob.delete({ where: { hash } }),
        this.#db.blobChunk.deleteMany({ where: { hash } }),
      ]);
    }
  }
}
