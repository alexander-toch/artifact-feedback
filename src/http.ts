import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { finished } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";

export const BODY_IDLE_MS = 30_000;
// Bodies sent at once. One that the client does not read keeps about 1 MB in memory.
const MAX_BODIES = 64;
const MAX_BODIES_PER_ARTIFACT = 24;
const LARGE_BODY_BYTES = 1024 * 1024;
export const SMALL_BODY_BYTES = 64 * 1024;

export class UploadError extends Error {
  override name = "UploadError";
  status: 408 | 413 | 415 | 422;
  constructor(status: 408 | 413 | 415 | 422, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

// Empty when there is no Node server, as with app.request().
export const bindings = (c: Context) => (c.env ?? {}) as Partial<HttpBindings>;

// For the log. Long parts are cut, because a whole slug or grant opens the artifact.
export function requestLine(c: Context): string {
  const path = new URL(c.req.url).pathname.replace(/[^/]{10,}/g, (part) => `${part.slice(0, 6)}…`);
  return `${c.req.method} ${path.slice(0, 100)}`;
}

export const matches = (ifNoneMatch: string, etag: string) =>
  ifNoneMatch.split(",").some((tag) => [etag, "*"].includes(tag.trim().replace(/^W\//, "")));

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

export type BodyQueue = ReturnType<typeof bodyQueue>;

// Resolves when the response may send its body, with false if the client left before that.
export function bodyQueue(idleMs: number) {
  const sending: string[] = [];
  const waiting: { key: string; start: () => void }[] = [];

  const startNext = () => {
    if (sending.length >= MAX_BODIES) return;
    // The newest first: behind a flood of unread requests, the oldest would wait for all of them.
    const next = waiting.findLastIndex(
      ({ key }) => sending.filter((other) => other === key).length < MAX_BODIES_PER_ARTIFACT,
    );
    if (next >= 0) waiting.splice(next, 1)[0].start();
  };

  return (c: Context, artifactId: string, size: number) =>
    new Promise<boolean>((resolve) => {
      const { incoming, outgoing } = bindings(c);
      if (!incoming || !outgoing) {
        resolve(true);
        return;
      }
      if (incoming.socket.destroyed) {
        resolve(false);
        return;
      }
      // Counted apart, so that a flood of large files does not hold up the page and its small files.
      const key = `${artifactId} ${size > LARGE_BODY_BYTES ? "large" : "small"}`;
      let started = false;
      const request = {
        key,
        start() {
          started = true;
          sending.push(key);
          outgoing.setTimeout(idleMs, () => outgoing.destroy());
          resolve(true);
        },
      };
      const enqueue = () => {
        waiting.push(request);
        startNext();
      };
      whenSentOrClosed(incoming.socket, outgoing, () => {
        if (started) sending.splice(sending.indexOf(key), 1);
        else if (waiting.includes(request)) waiting.splice(waiting.indexOf(request), 1);
        outgoing.off("socket", enqueue);
        resolve(false);
        startNext();
      });
      // A pipelined response gets the socket only when the one before it is sent.
      if (outgoing.socket) enqueue();
      else outgoing.once("socket", enqueue);
    });
}
