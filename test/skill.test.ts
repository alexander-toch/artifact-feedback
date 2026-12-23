import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { PrismaStore } from "@siteping/adapter-prisma";
import { expect, onTestFinished, test } from "vitest";
import { createApp } from "../src/app.ts";
import { Artifacts } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { testDb } from "./helpers.ts";

const TOKEN = `"\\$(id)'\`${"t".repeat(32)}`;
const SECRET = "s".repeat(32);
const BASE = "https://review.example.org";
const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8");
const blocks = [...skill.matchAll(/^```bash\n(.*?)^```/gms)].map(([, block]) => block);

async function app(env: Record<string, string> = {}) {
  const config = loadConfig({ PUBLIC_URL: BASE, PUBLISH_TOKEN: TOKEN, SECRET, ...env });
  const db = await testDb();
  return createApp({ config, db, artifacts: new Artifacts(db), comments: new PrismaStore(db) });
}

test("GET /skill.md: no token needed, text/markdown, contains publicUrl and no secrets", async () => {
  const password = "open sesame";
  const res = await (await app({ REVIEW_PASSWORD: password })).request("/skill.md");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  const served = await res.text();
  expect(served).toMatch(/^---\nname: artifact-feedback\ndescription: .+\n---\n/);
  expect(served).toContain(BASE);
  expect(served).not.toContain("example.com");
  for (const secret of [TOKEN, SECRET, password]) expect(served).not.toContain(secret);
});

test("the skill has a command for every agent route, and no other", async () => {
  const commands = [...skill.matchAll(/(?:^|`)af ([A-Z]+) "?(\/[^"?`\s]+)/gm)].map(
    ([, method, path]) => `${method} ${path.replace(/\b[A-Z][A-Z_]+\b/g, ":x")}`,
  );
  const routes = (await app()).routes
    .filter(({ method, path }) => method !== "ALL" && /^\/api\/(?!siteping)/.test(path))
    .map(({ method, path }) => `${method} ${path.replace(/:\w+/g, ":x")}`);
  expect([...new Set(commands)].sort()).toEqual([...new Set(routes)].sort());
});

async function shell(answer: RequestListener) {
  const home = mkdtempSync(join(tmpdir(), "af-skill-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "tmp"));
  const server = createServer(answer).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());

  const run = async (script: string, interrupted?: Promise<void>) => {
    const child = spawn("sh", ["-c", script], {
      cwd: home,
      // Its own process group, which is what Ctrl-C reaches.
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: join(home, "tmp"),
        ARTIFACTS_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        ARTIFACTS_TOKEN: TOKEN,
      },
    });
    child.stdin.end();
    void interrupted?.then(() => process.kill(-(child.pid as number), "SIGINT"));
    const [out, err, [code]] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      once(child, "close"),
    ]);
    expect(out + err).not.toContain(TOKEN);
    return { out, err, code: code as number };
  };
  const setup = blocks.find((block) => block.includes("<<'AF'"))?.split(/^AF\n/m)[0];
  const install = (before = "") => run(`${before}${setup}AF\n`);
  expect((await install()).code).toBe(0);
  const af = (args: string, interrupted?: Promise<void>) =>
    run(`. ~/.config/artifact-feedback/af.sh\naf ${args}`, interrupted);
  return { home, af, install, leftovers: () => readdirSync(join(home, "tmp")) };
}

const json = { "content-type": "application/json" };
const html = { "content-type": "text/html; charset=utf-8" };

test.each<[string, string, number, Record<string, string>, string]>([
  ["a redirect", "DELETE /x", 302, { location: "/login" }, ""],
  ["a permanent redirect", "GET /x", 308, { location: "/login" }, ""],
  ["a login page", "GET /x", 200, html, "<form>"],
  ["a login page for a delete", "DELETE /x", 200, html, "<form>"],
  ["JSON for a delete", "DELETE /x", 200, json, "{}"],
  ["a gateway error page", "GET /x", 502, html, "<h1>Bad gateway"],
  ["an empty success", "GET /x", 204, {}, ""],
])("af takes %s for a failure", async (_, args, status, headers, body) => {
  const { af, leftovers } = await shell((_, res) => res.writeHead(status, headers).end(body));
  const { out, err, code } = await af(args);
  expect(code).not.toBe(0);
  expect(out).toBe("");
  expect(err).toContain(`HTTP ${status}, not an answer from artifact-feedback, check ARTIFACTS_URL`);
  expect(err).not.toContain("<");
  expect(leftovers()).toEqual([]);
});

test("af reports a missing, a cut off and a refusing answer", async () => {
  const { af } = await shell((req, res) => {
    if (req.url === "/none") req.socket.destroy();
    else if (req.url === "/cut") {
      res.writeHead(200, { ...json, "content-length": "99" }).write("{}");
      setTimeout(() => res.destroy(), 50);
    } else res.writeHead(409, json).end('{"error":"The latest version is 4","latest":4}');
  });
  for (const path of ["/none", "/cut"]) {
    const { out, err, code } = await af(`GET ${path}`);
    expect([code, out]).toEqual([1, ""]);
    expect(err).toContain("no complete answer");
  }
  const refused = await af("POST /old - </dev/null");
  expect(refused.code).toBe(1);
  expect(refused.err).toBe('af: HTTP 409 {"error":"The latest version is 4","latest":4}\n');
});

test("af sends the token, a page, a folder and JSON, and says so when it worked", async () => {
  const seen: { auth?: string; type?: string; method?: string; body: Buffer }[] = [];
  const { home, af, leftovers } = await shell(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { authorization: auth, "content-type": type } = req.headers;
    seen.push({ auth, type, method: req.method, body: Buffer.concat(chunks) });
    if (req.method === "DELETE") res.writeHead(204).end();
    else res.writeHead(201, json).end('{"ok":true}');
  });
  mkdirSync(join(home, "my site"));
  writeFileSync(join(home, "my site/index.html"), "in the folder");
  writeFileSync(join(home, "page.html"), "one page");

  expect((await af("POST /x page.html")).out).toBe('{"ok":true}\n');
  expect((await af('POST /x "my site"')).code).toBe(0);
  writeFileSync(join(home, "my site/.env"), "KEY=1");
  expect((await af('POST /x "my site" index.html')).code).toBe(0);
  expect((await af('PATCH /x - <<\'JSON\'\n{"a": "`id` $(id) it\'s"}\nJSON\n')).code).toBe(0);
  expect((await af("DELETE /x")).out).toBe("deleted\n");
  expect(seen.map(({ auth }) => auth)).toEqual(Array(5).fill(`Bearer ${TOKEN}`));
  expect(seen[0]).toMatchObject({ type: "text/html", body: Buffer.from("one page") });
  expect(seen[1].type).toBe("application/gzip");
  expect(gunzipSync(seen[1].body).toString()).toContain("in the folder");
  const named = gunzipSync(seen[2].body).toString();
  expect(named).toContain("in the folder");
  expect(named).not.toContain(".env");
  expect(seen[3].type).toBe("application/json");
  expect(seen[3].body.toString()).toBe('{"a": "`id` $(id) it\'s"}\n');

  expect((await af("POST /x missing.html")).code).not.toBe(0);
  // Root can read everything.
  if (process.getuid?.() !== 0) {
    writeFileSync(join(home, "my site/secret"), "x", { mode: 0 });
    expect((await af('POST /x "my site"')).code).not.toBe(0);
  }
  expect(seen).toHaveLength(5);
  expect(leftovers()).toEqual([]);
});

test("af puts a download into a new folder and refuses a broken one", async () => {
  const { af, leftovers } = await shell((req, res) => {
    const type = req.url === "/page" ? "text/html; charset=utf-8" : "application/gzip";
    res.writeHead(200, { "content-type": type, "X-Artifact-Version": "12" }).end("<p>x</p>");
  });
  const { out } = await af("GET /page");
  const [, folder] = /^version 12 is in (.+)\n$/.exec(out) ?? [];
  expect(readFileSync(join(folder, "index.html"), "utf8")).toBe("<p>x</p>");
  rmSync(folder, { recursive: true });
  const broken = await af("GET /broken");
  expect(broken.code).not.toBe(0);
  expect(broken.out).toBe("");
  expect(leftovers()).toEqual([]);
});

test("af cleans up when it is interrupted, and the setup replaces an old af.sh under noclobber", async () => {
  let arrived = () => {};
  const request = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const { home, af, install, leftovers } = await shell(() => arrived());
  const { code } = await af("GET /never", request);
  expect(code).not.toBe(0);
  expect(leftovers()).toEqual([]);

  const file = join(home, ".config/artifact-feedback/af.sh");
  writeFileSync(file, "old");
  expect((await install("set -C\n")).code).toBe(0);
  expect(readFileSync(file, "utf8")).toContain("af() (");
});
