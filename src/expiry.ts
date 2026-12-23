import { type Artifacts, yieldToOthers } from "./artifacts.ts";
import { type Db, emptyLogAfterDeletion } from "./db.ts";

export type Expirable = { expireAfterDays: number | null; lastActivityAt: Date };

const DAY_MS = 86_400_000;
const RUN_EVERY_MS = 3_600_000;
// Time to undo a wrong setting, to set the clock, and for the old instance of a deploy to stop.
const FIRST_RUN_MS = 600_000;

// Null: never. The API's expiresAt and the deletion both use it.
export function expiresAt(artifact: Expirable, defaultDays: number | undefined): Date | null {
  const days = artifact.expireAfterDays ?? defaultDays;
  return days ? new Date(artifact.lastActivityAt.getTime() + days * DAY_MS) : null;
}

const dueBy = (defaultDays: number | undefined, now: Date) => (artifact: Expirable) => {
  const at = expiresAt(artifact, defaultDays);
  return at !== null && at <= now;
};

export async function deleteExpired(
  artifacts: Artifacts,
  defaultDays: number | undefined,
  now: Date,
  signal?: AbortSignal,
): Promise<string[]> {
  const due = dueBy(defaultDays, now);
  const deleted: string[] = [];
  for (const { id, slug } of (await artifacts.list()).filter(due)) {
    await yieldToOthers();
    if (signal?.aborted) break;
    try {
      const artifact = await artifacts.deleteIf(slug, due);
      if (!artifact) continue;
      deleted.push(slug);
      const days = artifact.expireAfterDays ?? defaultDays;
      console.log(`Deleted artifact ${id} after ${days} days without activity`);
    } catch (error) {
      console.error(`Could not delete expired artifact ${id}`, error);
    }
  }
  return deleted;
}

async function announce(artifacts: Artifacts, defaultDays: number | undefined, inMs: number): Promise<void> {
  const count = (await artifacts.list()).filter(dueBy(defaultDays, new Date())).length;
  if (!count && !defaultDays) return;
  const on = defaultDays ? `Expiry is on (${defaultDays} days). ` : "";
  const subject = count === 1 ? "1 artifact is" : `${count} artifacts are`;
  const due = count
    ? `${subject} due and will be deleted in ${Math.ceil(inMs / 60_000)} minutes.`
    : "No artifacts are due.";
  console.log(on + due);
}

// Hourly, except for unused content, which only a crash leaves behind. The returned function stops it and
// waits for a running step.
export function startExpiry(
  artifacts: Artifacts,
  db: Db,
  defaultDays: number | undefined,
  firstRunMs = FIRST_RUN_MS,
): () => Promise<void> {
  const stopped = new AbortController();
  let running: Promise<unknown> | undefined;

  const expire = () =>
    deleteExpired(artifacts, defaultDays, new Date(), stopped.signal).catch((error) =>
      console.error("Expiry run failed", error),
    );
  const cleanUp = async (what: string, remove: (signal: AbortSignal) => Promise<number>) => {
    if (stopped.signal.aborted) return;
    try {
      const count = await remove(stopped.signal);
      if (count) console.log(`Removed leftovers: ${count} ${what}`);
    } catch (error) {
      console.error(`Could not remove leftover ${what}`, error);
    }
  };
  const run = async (first: boolean) => {
    await expire();
    await cleanUp("comments", (signal) => artifacts.removeOrphanedComments(signal));
    if (first) await cleanUp("unused files", (signal) => artifacts.removeUnusedContent(signal));
    await emptyLogAfterDeletion(db).catch((error) =>
      console.error("Could not empty the write-ahead log", error),
    );
  };
  const start = (step: () => Promise<unknown>) => {
    running ??= step().finally(() => {
      running = undefined;
    });
  };

  const announced = announce(artifacts, defaultDays, firstRunMs).catch((error) =>
    console.error("Could not count expired artifacts", error),
  );
  let hourly: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    start(() => run(true));
    hourly = setInterval(() => start(() => run(false)), RUN_EVERY_MS).unref();
  }, firstRunMs).unref();
  return async () => {
    stopped.abort();
    clearTimeout(first);
    clearInterval(hourly);
    await Promise.all([announced, running]);
  };
}
