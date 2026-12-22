import { setImmediate as yieldToOthers } from "node:timers/promises";
import type { Artifacts } from "./artifacts.ts";

export type Expirable = { expireAfterDays: number | null; lastActivityAt: Date };

const DAY_MS = 86_400_000;
const RUN_EVERY_MS = 3_600_000;

// Null: never. The API's expiresAt and the deletion both come from here, so they cannot disagree.
export function expiresAt(artifact: Expirable, defaultDays: number | undefined): Date | null {
  const days = artifact.expireAfterDays ?? defaultDays;
  return days ? new Date(artifact.lastActivityAt.getTime() + days * DAY_MS) : null;
}

export async function deleteExpired(
  artifacts: Artifacts,
  defaultDays: number | undefined,
  now: Date,
  signal?: AbortSignal,
): Promise<string[]> {
  const due = (artifact: Expirable) => {
    const at = expiresAt(artifact, defaultDays);
    return at !== null && at <= now;
  };
  const deleted: string[] = [];
  for (const { slug } of (await artifacts.list()).filter(due)) {
    // SQLite calls are synchronous, so many deletions in a row would block every request.
    await yieldToOthers();
    if (signal?.aborted) break;
    try {
      const artifact = await artifacts.deleteIf(slug, due);
      if (!artifact) continue;
      deleted.push(slug);
      const days = artifact.expireAfterDays ?? defaultDays;
      console.log(`Deleted artifact ${slug} after ${days} days without activity`);
    } catch (error) {
      console.error(`Could not delete expired artifact ${slug}`, error);
    }
  }
  return deleted;
}

// The returned function stops the timer at once and resolves when a running step has finished.
export function startExpiry(artifacts: Artifacts, defaultDays: number | undefined): () => Promise<void> {
  const stopped = new AbortController();
  let running: Promise<void> | undefined;

  const run = async () => {
    try {
      await deleteExpired(artifacts, defaultDays, new Date(), stopped.signal);
      if (stopped.signal.aborted) return;
      const { content, chunks, comments } = await artifacts.sweep();
      if (content || chunks || comments) {
        console.log(
          `Removed leftovers: ${content} unused files, ${chunks} content chunks, ${comments} comments`,
        );
      }
    } catch (error) {
      console.error("Expiry run failed", error);
    }
  };
  const start = () => {
    running ??= run().finally(() => {
      running = undefined;
    });
  };

  start();
  const timer = setInterval(start, RUN_EVERY_MS).unref();
  return async () => {
    stopped.abort();
    clearInterval(timer);
    await running;
  };
}
