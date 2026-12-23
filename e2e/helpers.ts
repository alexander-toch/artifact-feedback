import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { buffer } from "node:stream/consumers";
import { createGzip } from "node:zlib";
import { type BrowserContext, test as base, expect, type Locator, type Page } from "@playwright/test";
import { pack } from "tar-stream";
import { compose } from "./servers.ts";

export { expect };

export const PLAIN = `http://localhost:${process.env.E2E_PLAIN_PORT}`;
// Has a password, a logo and a bright accent color.
export const BRANDED = `http://localhost:${process.env.E2E_BRANDED_PORT}`;
export const PASSWORD = "open-sesame";
export const TOKEN = "local-only-publish-token-not-for-deployment";
export const SECRET = "local-only-secret-not-for-deployment";

// The only names of SitePing's own that the tests use. Everything else is found by role and text.
export const SITEPING = {
  widget: "siteping-widget",
  namePrompt: ".sp-identity-modal",
};

export type Published = { slug: string; url: string; version: number };
export type Feedback = {
  id: string;
  status: string;
  type: string;
  version: number;
  page: string;
  author: string;
  message: string;
  element: { selector: string; text: string; anchor: string | null };
  replies: { author: string; team: boolean; message: string }[];
};

type Files = Record<string, string | Buffer>;

export async function api<T = unknown>(
  method: string,
  path: string,
  body?: string | Buffer | object,
  server = PLAIN,
): Promise<T> {
  const type =
    typeof body === "string" ? "text/html" : Buffer.isBuffer(body) ? "application/gzip" : "application/json";
  const response = await fetch(`${server}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": type },
    body:
      typeof body === "string" || body === undefined
        ? body
        : Buffer.isBuffer(body)
          ? new Uint8Array(body)
          : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

function readFolder(folder: string): Files {
  const paths = readdirSync(folder, { recursive: true, encoding: "utf8" }).map((name) => join(folder, name));
  const files = paths.filter((path) => statSync(path).isFile());
  return Object.fromEntries(files.map((path) => [relative(folder, path), readFileSync(path)]));
}

function tarball(files: Files): Promise<Buffer> {
  const tar = pack();
  for (const [name, data] of Object.entries(files)) tar.entry({ name }, data);
  tar.finalize();
  return buffer(tar.pipe(createGzip()));
}

// Content is HTML, a folder or files by path. With a slug it becomes the next version of that artifact.
export async function publish(
  content: string | Files,
  { slug, server = PLAIN }: { slug?: string; server?: string } = {},
): Promise<Published> {
  const isHtml = typeof content === "string" && content.includes("<");
  const body = isHtml ? content : await tarball(typeof content === "string" ? readFolder(content) : content);
  return api("POST", slug ? `/artifacts/${slug}/versions?force=true` : "/artifacts", body, server);
}

// What an agent reads, oldest first.
export async function feedback(slug: string, server = PLAIN): Promise<Feedback[]> {
  const { items } = await api<{ items: Feedback[] }>(
    "GET",
    `/artifacts/${slug}/feedback?status=all`,
    undefined,
    server,
  );
  return items;
}

export const setStatus = (id: string, status: string) => api("PATCH", `/feedback/${id}`, { status });
export const teamReply = (id: string, message: string) =>
  api("POST", `/feedback/${id}/replies`, { author: "Alex", message });

const COPY = `
const [slug, count] = process.argv.slice(1);
const db = require("better-sqlite3")("/data/artifacts.db");
const comment = db.prepare("select f.* from SitepingFeedback f join Artifact a on a.id = f.projectName where a.slug = ?").get(slug);
const place = db.prepare("select * from SitepingAnnotation where feedbackId = ?").get(comment.id);
const insert = (table, row) => {
  const names = Object.keys(row);
  db.prepare(\`insert into \${table} (\${names}) values (\${names.map((name) => "@" + name)})\`).run(row);
};
db.transaction(() => {
  for (let i = 1; i <= count; i++) {
    const id = comment.id + "-" + i;
    const createdAt = new Date(Date.parse(comment.createdAt) + i).toISOString().replace("Z", "+00:00");
    insert("SitepingFeedback", { ...comment, id, clientId: id, message: "Copy " + i, createdAt });
    insert("SitepingAnnotation", { ...place, id, feedbackId: id });
  }
})();`;

// Multiplies the artifact's only comment in the test server's database: the API takes 60 writes a minute.
export const copyComment = (slug: string, count: number) =>
  compose("exec", "--no-TTY", "plain", "node", "-e", COPY, "--", slug, String(count));

type Noise = { allow(pattern: RegExp): void };

function listen(context: BrowserContext, noise: string[]) {
  context.on("weberror", (error) => noise.push(`uncaught: ${error.error().message}`));
  context.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) noise.push(`${message.type()}: ${message.text()}`);
  });
  context.on("request", (request) => {
    const { protocol, origin } = new URL(request.url());
    if (protocol.startsWith("http") && ![PLAIN, BRANDED].includes(origin))
      noise.push(`other host: ${request.url()}`);
  });
}

// Every test fails on errors in the console and on requests to other hosts, unless it allows them.
export const test = base.extend<{ noise: Noise }>({
  noise: [
    async ({ context }, use, { errors }) => {
      const heard: string[] = [];
      // The second one is about the scripts of Playwright itself.
      const allowed = [/favicon\.ico/, /debugger eval code/];
      listen(context, heard);
      await use({ allow: (pattern) => void allowed.push(pattern) });
      // A failed test is in the trace, and its screenshot causes messages of its own.
      if (errors.length > 0) return;
      const unexpected = heard.filter((message) => !allowed.some((pattern) => pattern.test(message)));
      expect(unexpected, "errors in the console and requests to other hosts").toEqual([]);
    },
    { auto: true },
  ],
});

export const artifact = (page: Page) => page.locator("iframe").contentFrame();
// For code that has to run in the artifact's own page.
export const artifactRoot = (page: Page) => artifact(page).locator(":root");
export const region = (page: Page, name: string) => artifact(page).getByRole("region", { name });
export const widget = (page: Page) => artifact(page).locator(SITEPING.widget);
export const launcher = (page: Page) => artifact(page).getByRole("button", { name: /^Feedback menu/ });
export const nameButton = (page: Page) => page.getByRole("button", { name: /, Change name$/ });
export const nameDialog = (page: Page) => page.getByRole("dialog", { name: "Your name" });
export const form = (page: Page) => artifact(page).getByRole("dialog", { name: "Feedback form" });
export const formText = (page: Page) => form(page).getByRole("textbox");
export const panel = (page: Page) => artifact(page).getByRole("complementary", { name: "Feedback panel" });
export const cards = (page: Page) => panel(page).getByRole("listitem", { name: /^Feedback #/ });
export const thread = (page: Page) => artifact(page).getByRole("dialog", { name: "Feedback detail" });
export const replies = (page: Page) =>
  thread(page).getByRole("list", { name: "Replies" }).getByRole("listitem");
export const replyText = (page: Page) => thread(page).getByRole("textbox");
// With a text: the pins of the comments that contain it.
export const pins = (page: Page, text = "") =>
  artifact(page).getByRole("button", { name: new RegExp(`^Feedback #\\d+: .* — .*${text}`, "s") });

export async function open(page: Page, url: string, { name }: { name?: string } = {}) {
  if (name) {
    await page.addInitScript((known) => {
      if (window === top && !localStorage.getItem("af:name")) localStorage.setItem("af:name", known);
    }, name);
  }
  await page.goto(url);
  await widgetIsThere(page);
}

// Firefox warns about a script that a navigation interrupts, so wait for this before leaving a page.
export const widgetIsThere = (page: Page) => expect(widget(page)).toBeAttached();

export async function unlock(page: Page, url: string) {
  await page.goto(url);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Open" }).click();
  await widgetIsThere(page);
}

const hasTouch = (page: Page) => (page.viewportSize()?.width ?? 0) < 500;
export const press = (page: Page, target: Locator) => (hasTouch(page) ? target.tap() : target.click());

export async function chooseFromMenu(page: Page, item: string) {
  await press(page, launcher(page));
  await press(page, artifact(page).getByRole("menuitem", { name: item }));
}

// Marks the target, which opens the comment form.
export async function mark(page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded();
  await chooseFromMenu(page, "Create new annotation");
  await expect(artifact(page).getByRole("application")).toBeVisible();
  const box = await target.boundingBox();
  if (!box) throw new Error("The target is not visible");
  const { x, y, width, height } = box;
  if (hasTouch(page)) await page.touchscreen.tap(x + 30, y + 20);
  else {
    await page.mouse.move(x + 8, y + 8);
    await page.mouse.down();
    await page.mouse.move(x + Math.min(width - 8, 260), y + Math.min(height - 6, 110), { steps: 6 });
    await page.mouse.up();
  }
  await expect(formText(page)).toBeVisible();
}

export async function giveName(page: Page, name: string) {
  await nameDialog(page).getByRole("textbox").fill(name);
  await nameDialog(page).getByRole("button", { name: "Save" }).click();
  await expect(nameDialog(page)).toBeHidden();
}

export async function send(page: Page) {
  const answered = page.waitForResponse((response) => response.request().method() === "POST");
  await press(page, form(page).getByRole("button", { name: "Send" }));
  expect((await answered).status()).toBe(201);
  await expect(form(page)).toBeHidden();
}

// For a reviewer whose name is known.
export async function comment(page: Page, target: Locator, text: string) {
  await mark(page, target);
  await formText(page).fill(text);
  await send(page);
}

export async function openPanel(page: Page) {
  await chooseFromMenu(page, "Show sidebar");
  await expect(panel(page)).toBeVisible();
}

export async function openThread(page: Page, text: string) {
  await cards(page).filter({ hasText: text }).click();
  await threadIsReady(page);
}

// SitePing moves the focus to Back just after opening, which would interrupt typing.
export const threadIsReady = (page: Page) =>
  expect(thread(page).getByRole("button", { name: "Back" })).toBeFocused();

export async function reply(page: Page, text: string) {
  await replyText(page).fill(text);
  await press(page, thread(page).getByRole("button", { name: "Send" }));
  await expect(replies(page).filter({ hasText: text })).toBeVisible();
}

export async function expectPinOn(page: Page, text: string, target: Locator) {
  await expect(async () => {
    const [pin, box] = await Promise.all([pins(page, text).boundingBox(), target.boundingBox()]);
    if (!pin || !box) throw new Error("The pin or its target is not visible");
    const [x, y] = [pin.x + pin.width / 2, pin.y + pin.height / 2];
    expect(x).toBeGreaterThan(box.x);
    expect(x).toBeLessThan(box.x + box.width + 14);
    expect(Math.abs(y - box.y)).toBeLessThan(60);
  }).toPass();
}

// Small steps, because one big jump would also run into the time limit of the request it causes.
export async function passTime(page: Page, seconds: number, until = () => false) {
  for (let passed = 0; passed < seconds && !until(); passed += 2) await page.clock.runFor(2000);
}

export const LIST = /\/api\/siteping\?/;
export const LATEST = /\/latest$/;

// Lets the clock run until the page asks for this address again. It needs page.clock.install().
export async function nextPoll(page: Page, address: RegExp) {
  let asked = false;
  const request = page.waitForRequest(address);
  request.then(
    () => {
      asked = true;
    },
    () => {},
  );
  await passTime(page, 70, () => asked);
  return (await request).response();
}

export function countRequests(page: Page, address: RegExp) {
  const counter = { count: 0 };
  page.on("request", (request) => {
    if (address.test(request.url())) counter.count++;
  });
  return counter;
}

// Messages between the page and the artifact that are on their way have arrived after this.
export async function settle(page: Page) {
  const turn = () => new Promise((resolve) => setTimeout(resolve));
  await page.evaluate(turn);
  await artifactRoot(page).evaluate(turn);
}
