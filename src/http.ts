import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { finished } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";
import { UploadError } from "./upload.ts";

export const BODY_IDLE_MS = 30_000;
export const SMALL_BODY_BYTES = 64 * 1024;

// Empty when there is no Node server, as with app.request().
export const bindings = (c: Context) => (c.env ?? {}) as Partial<HttpBindings>;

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
