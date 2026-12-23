import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, inject, onTestFinished, test, vi } from "vitest";
import { openDb } from "../src/db.ts";

const TOKEN = "t".repeat(40);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const PAGE = Buffer.from(`<title>Slow</title>${"x".repeat(100_000)}`);
const LONG = "y".repeat(5000);

async function freePort() {
  const server = net.createServer().listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

// About 5 MB of replies, more than the socket buffers hold.
async function seed(dataDir: string) {
  const db = await openDb(dataDir);
  await db.artifact.create({ data: { id: "talk", slug: "talk", title: "Talk" } });
  const feedback = {
    id: "f",
    projectName: "talk",
    clientId: "f",
    type: "bug",
    message: "Looks off",
    url: "/index.html",
    viewport: "1280x720",
    userAgent: "",
    authorName: "Ann",
    authorEmail: "ann@x.test",
  };
  await db.sitepingFeedback.create({ data: feedback });
  for (let i = 0; i < 1000; i++) {
    const reply = {
      feedbackId: "f",
      clientId: `r${i}`,
      body: LONG,
      authorName: "Bob",
      authorEmail: "b@x.test",
    };
    await db.sitepingComment.create({ data: reply });
  }
  await db.$disconnect();
}

async function start(prepare?: (dataDir: string) => Promise<void>, env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(inject("templateDir"), "shutdown-"));
  cpSync(join(inject("templateDir"), "artifacts.db"), join(dataDir, "artifacts.db"));
  await prepare?.(dataDir);
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(port),
      PUBLIC_URL: `http://localhost:${port}`,
      PUBLISH_TOKEN: TOKEN,
      SECRET: "s".repeat(40),
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  const [firstLine] = await once(child.stdout, "data");

  const refusing = () =>
    vi.waitFor(async () => {
      const socket = net.connect(port, "localhost");
      try {
        await expect(once(socket, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
      } finally {
        socket.destroy();
      }
    });
  return { dataDir, port, child, exited, refusing, firstLine: String(firstLine) };
}

const answer = async (request: http.ClientRequest) => {
  const [response] = (await once(request, "response")) as [IncomingMessage];
  return response;
};

// Sends half of an upload and waits until the server is handling it.
async function halfUpload(port: number, agent?: http.Agent) {
  const request = http.request({
    port,
    agent,
    method: "POST",
    path: "/api/artifacts",
    headers: { ...AUTH, "content-type": "text/html", "content-length": PAGE.length, expect: "100-continue" },
  });
  await once(request, "continue");
  request.write(PAGE.subarray(0, PAGE.length / 2));
  return { request, finish: () => request.end(PAGE.subarray(PAGE.length / 2)) };
}

async function integrity(dataDir: string) {
  const db = await openDb(dataDir);
  onTestFinished(() => db.$disconnect());
  const check = await db.$queryRawUnsafe<{ integrity_check: string }[]>("PRAGMA integrity_check");
  expect(check).toEqual([{ integrity_check: "ok" }]);
  return db;
}

test("the first line says what runs and how, without secrets", async () => {
  const plain = await start(undefined, { VERSION: "", COMMIT: "" });
  expect(plain.firstLine).toBe(
    `artifact-feedback dev on port ${plain.port} for http://localhost:${plain.port}: ` +
      "uploads up to 25 MB, review password off, expiry off\n",
  );
  const set = await start(undefined, {
    VERSION: "0.1.0",
    COMMIT: "0123456789abcdef",
    REVIEW_PASSWORD: "open-sesame",
    MAX_UPLOAD_MB: "50",
    EXPIRE_AFTER_DAYS: "30",
  });
  expect(set.firstLine).toBe(
    `artifact-feedback 0.1.0 (0123456) on port ${set.port} for http://localhost:${set.port}: ` +
      "uploads up to 50 MB, review password on, expiry after 30 days\n",
  );
});

test("SIGTERM lets a slow upload and a slow download finish, then exits 0", async () => {
  const { dataDir, port, child, exited, refusing } = await start(seed);
  const agent = new http.Agent({ keepAlive: true });
  onTestFinished(() => agent.destroy());
  // Leaves an idle keep-alive connection behind.
  await text(await answer(http.get({ port, agent, path: "/healthz" })));

  const upload = await halfUpload(port, agent);
  const list = await answer(http.get({ port, agent, path: "/api/artifacts/talk/feedback", headers: AUTH }));
  list.pause();

  child.kill("SIGTERM");
  await refusing();
  upload.finish();
  const uploaded = await answer(upload.request);
  expect(uploaded.statusCode).toBe(201);
  expect(JSON.parse(await text(uploaded))).toMatchObject({ version: 1 });
  expect(JSON.parse(await text(list)).items[0].replies).toHaveLength(1000);

  const answered = Date.now();
  expect(await exited).toEqual([0, null]);
  // Without closing idle connections this takes Node's keep-alive timeout of 5 seconds.
  expect(Date.now() - answered).toBeLessThan(3000);
  const db = await integrity(dataDir);
  expect(await db.version.count()).toBe(1);
}, 20_000);

test("a request that does not end is cut off after 10 seconds", async () => {
  const { dataDir, port, child, exited } = await start();
  const upload = await halfUpload(port);
  const cut = once(upload.request, "response");

  const signalled = Date.now();
  child.kill("SIGINT");
  await expect(cut).rejects.toMatchObject({ code: "ECONNRESET" });
  expect(Date.now() - signalled).toBeGreaterThan(9_500);
  expect(await exited).toEqual([0, null]);
  expect(Date.now() - signalled).toBeLessThan(14_000);
  const db = await integrity(dataDir);
  expect(await db.artifact.count()).toBe(0);
  expect(await db.blobChunk.count()).toBe(0);
}, 20_000);

test("a second signal exits at once", async () => {
  const { port, child, exited, refusing } = await start();
  const upload = await halfUpload(port);
  upload.request.on("error", () => {});

  child.kill("SIGTERM");
  await refusing();
  const again = Date.now();
  child.kill("SIGTERM");
  expect(await exited).toEqual([1, null]);
  expect(Date.now() - again).toBeLessThan(2000);
});
