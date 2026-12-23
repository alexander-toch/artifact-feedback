import type { Server, ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";
import { finished } from "node:stream";

const GRACE_MS = 10_000;

// Call right after the server is created, before its first connection.
// stop runs when the signal arrives, close once no request is left.
export function shutdownOnSignal(
  server: Server,
  stop: () => Promise<unknown>,
  close: () => Promise<unknown>,
): void {
  const unsent = new Map<Socket, number>();
  let stopping = false;
  server.on("connection", (socket: Socket) => {
    unsent.set(socket, 0);
    socket.once("close", () => unsent.delete(socket));
  });
  server.on("request", ({ socket }, response: ServerResponse) => {
    unsent.set(socket, (unsent.get(socket) ?? 0) + 1);
    finished(response, () => {
      const left = (unsent.get(socket) ?? 1) - 1;
      if (unsent.has(socket)) unsent.set(socket, left);
      if (stopping && left === 0) socket.destroy();
    });
  });

  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    // Not server.close(): it also destroys connections whose ended response is still being sent.
    const drained = new Promise((resolve) => NetServer.prototype.close.call(server, resolve));
    const stopped = stop();
    for (const [socket, left] of unsent) if (left === 0) socket.destroy();
    const cut = setTimeout(() => server.closeAllConnections(), GRACE_MS);
    await drained;
    clearTimeout(cut);
    await stopped;
    await close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
