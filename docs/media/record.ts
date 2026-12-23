import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Locator, type Page } from "@playwright/test";
import start from "../../e2e/servers.ts";

type Point = { x: number; y: number };
type Camera = Point & { width: number };
type Picture = { who: string; url?: string; image?: string; terminal?: string };
type Frame = {
  picture: Picture;
  camera: Camera;
  pointer: Point | null;
  pressed: boolean;
  caption: string;
  fade?: { from: Frame; left: number };
};

const FPS = 12;
const OUT = process.argv[2] ?? import.meta.dirname;
const APP = { width: 1160, height: 730 };
const STAGE = { width: 960, height: 718, bar: 44, view: 604 };
const HOME: Camera = { x: 0, y: 0, width: APP.width };

const STAGE_HTML = `<!doctype html>
<style>
  * { box-sizing: border-box; margin: 0 }
  body { width: ${STAGE.width}px; height: ${STAGE.height}px; overflow: hidden; background: #f6f6f6; color: #1b1b1b; font-family: system-ui, sans-serif }
  #bar { display: flex; align-items: center; gap: 20px; height: ${STAGE.bar}px; padding: 0 20px; background: #e4e4e4; font-size: 18px; white-space: nowrap }
  #who { font-weight: 600 }
  #url { flex: 1; padding: 3px 14px; border-radius: 6px; background: #fff; color: #5c5c5c }
  #view { position: relative; height: ${STAGE.view}px; overflow: hidden; background: #1b1b1b }
  #image { position: absolute; width: ${APP.width}px; transform-origin: 0 0 }
  #terminal { padding: 26px 28px; color: #b4b4b4; font: 22px/35px ui-monospace, Menlo, Consolas, monospace; white-space: pre }
  #terminal b { color: #fff; font-weight: 400 }
  #terminal i { color: #7c7c7c; font-style: normal }
  #pointer { position: absolute; left: -3px; top: -2px; width: 34px; transform-origin: 3px 2px; filter: drop-shadow(0 1px 2px #0006) }
  #caption { height: ${STAGE.height - STAGE.bar - STAGE.view}px; border-top: 1px solid #dcdcdc; text-align: center; font-size: 34px; font-weight: 600; line-height: 70px; letter-spacing: -0.01em }
  #ghost { position: absolute; inset: 0; width: 100%; clip-path: inset(0 0 ${STAGE.height - STAGE.bar - STAGE.view}px) }
  .dark #bar { background: #333; color: #ececec }
  .dark #url, .still #caption, [hidden] { display: none }
  .still, .still #view { height: auto }
</style>
<div id="bar"><span id="who"></span><span id="url"></span></div>
<div id="view">
  <img id="image">
  <div id="terminal"></div>
  <svg id="pointer" viewBox="0 0 24 24"><path d="M2 1.5v18l4.7-4.4 3 7 3.3-1.4-3-6.9h6.5z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>
</div>
<p id="caption"></p>
<img id="ghost">`;

const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const between = (from: number, to: number, t: number) => from + (to - from) * t;
const asHtml = (text: string) => text.replace(/[&<]/g, (sign) => (sign === "&" ? "&amp;" : "&lt;"));
const json = (value: unknown) => asHtml(JSON.stringify(value));
const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;

const frames: Frame[] = [];
const now: Frame = { picture: { who: "" }, camera: HOME, pointer: null, pressed: false, caption: "" };

function hold(seconds: number) {
  for (let i = 0; i < Math.round(seconds * FPS); i++) frames.push({ ...now });
}

// Shows what was set since the last frame, softly.
function dissolve() {
  const from = frames.at(-1) as Frame;
  for (const left of [0.75, 0.5, 0.25]) frames.push({ ...now, fade: { from, left } });
}

function move(seconds: number, to: { pointer?: Point; camera?: Camera }) {
  const { pointer, camera } = now;
  const steps = Math.round(seconds * FPS);
  for (let i = 1; i <= steps; i++) {
    const t = ease(i / steps);
    if (to.pointer) {
      const from = pointer ?? to.pointer;
      now.pointer = { x: between(from.x, to.pointer.x, t), y: between(from.y, to.pointer.y, t) };
    }
    if (to.camera) {
      const width = between(camera.width, to.camera.width, t);
      // Zooming towards a fixed point looks straight, moving the corner evenly looks curved.
      const share =
        to.camera.width === camera.width ? t : (width - camera.width) / (to.camera.width - camera.width);
      now.camera = {
        x: between(camera.x, to.camera.x, share),
        y: between(camera.y, to.camera.y, share),
        width,
      };
    }
    hold(1 / FPS);
  }
}

async function settledShot(page: Page, clip?: Point & { width: number; height: number }): Promise<Buffer> {
  let last: Buffer = Buffer.alloc(0);
  for (let i = 0; i < 40; i++) {
    const next = await page.screenshot({ animations: "disabled", clip });
    if (next.equals(last)) return next;
    last = next;
    await page.waitForTimeout(60);
  }
  throw new Error("The page does not come to rest");
}

const owners = new Map<Page, string>();

async function look(page: Page) {
  now.picture = { who: owners.get(page) ?? "", url: page.url(), image: dataUrl(await settledShot(page)) };
}

const stop = await start();
process.once("SIGINT", () => process.kill(process.pid, "SIGTERM"));
const work = mkdtempSync(join(tmpdir(), "artifact-feedback-media-"));
process.once("exit", () => rmSync(work, { recursive: true, force: true }));
let browser: Browser | undefined;
try {
  // The helpers read the ports when they are loaded.
  const e2e = await import("../../e2e/helpers.ts");
  const { artifact, pins } = e2e;

  const skill = await (await fetch(`${e2e.PLAIN}/skill.md`)).text();
  const helper = skill.match(/<<'AF'\n(.*?\n)AF\n/s)?.[1];
  if (!helper) throw new Error("The skill has no af helper");
  writeFileSync(join(work, "af.sh"), helper);
  cpSync("examples/demo", join(work, "checkout"), { recursive: true });

  const variables: Record<string, string> = {};
  const run = (command: string) => {
    const env = { ...process.env, ...variables, ARTIFACTS_URL: e2e.PLAIN, ARTIFACTS_TOKEN: e2e.TOKEN };
    return JSON.parse(
      execFileSync("bash", ["-c", `. ./af.sh\n${command}`], { cwd: work, env, encoding: "utf8" }),
    );
  };

  const terminal = (...lines: string[]) => {
    now.picture = { who: "Agent’s terminal", terminal: lines.join("\n") };
  };
  const prompt = (text = "") => `<i>$</i> <b>${asHtml(text)}</b>`;

  // Types the command, runs it and shows its answer in the short form.
  function agent<T>(before: string[], command: string, short: (answer: T) => string): string[] {
    for (let end = 5; end < command.length; end += 5) {
      terminal(...before, prompt(command.slice(0, end)));
      hold(1 / FPS);
    }
    terminal(...before, prompt(command));
    hold(0.3);
    const lines = [...before, prompt(command), short(run(command))];
    terminal(...lines);
    return lines;
  }

  const reply = (id: string, message: string) =>
    `af POST /api/feedback/$${id}/replies - <<'JSON'\n{"author": "Alex",\n "message": ${JSON.stringify(message)}}\nJSON`;
  const resolve = (id: string) => `af PATCH /api/feedback/$${id} - <<'JSON'\n{"status": "resolved"}\nJSON`;

  browser = await chromium.launch();
  const visit = async (who: string, url: string) => {
    const context = await (browser as Browser).newContext({
      viewport: APP,
      deviceScaleFactor: 2,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    owners.set(page, who);
    await page.clock.install();
    await e2e.open(page, url);
    return page;
  };

  const boxOf = async (target: Locator) => {
    const box = await target.boundingBox();
    if (!box) throw new Error("The target is not visible");
    return box;
  };
  const middle = async (target: Locator): Promise<Point> => {
    const { x, y, width, height } = await boxOf(target);
    return { x: x + width / 2, y: y + height / 2 };
  };

  const click = async (page: Page, target: Locator, seconds = 0.6, camera?: Camera) => {
    const pointer = await middle(target);
    move(seconds, { pointer, camera });
    now.pressed = true;
    hold(2 / FPS);
    await page.mouse.click(pointer.x, pointer.y);
    now.pressed = false;
  };

  const type = async (page: Page, text: string, step = 2) => {
    for (let at = 0; at < text.length; at += step) {
      await page.keyboard.type(text.slice(at, at + step));
      await look(page);
      hold(1 / FPS);
    }
  };

  const draw = async (page: Page, from: Point, to: Point) => {
    now.pressed = true;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    const steps = 7;
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      now.pointer = { x: between(from.x, to.x, t), y: between(from.y, to.y, t) };
      await page.mouse.move(now.pointer.x, now.pointer.y);
      await look(page);
      hold(1 / FPS);
    }
    await page.mouse.up();
    now.pressed = false;
  };

  const QUESTION = { dana: "Is the phone number required?", marek: "When does Express arrive?" };
  const PHONE: Camera = { x: 300, y: 272, width: 700 };
  const EXPRESS: Camera = { x: 40, y: 252, width: 760 };
  const TOP: Camera = { x: 360, y: 0, width: 800 };
  const closeUp = (height: number) => ({ x: TOP.x, y: TOP.y, width: TOP.width, height });

  // Headless browsers do not draw the native list, so Chromium shows the same one as part of the page.
  const versionList = async () => {
    await dana.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync("#version, #version::picker(select) { appearance: base-select }");
      document.adoptedStyleSheets = [sheet];
    });
    await dana.getByRole("combobox", { name: "Version" }).click();
    const png = await settledShot(dana, closeUp(395));
    await dana.keyboard.press("Escape");
    await dana.evaluate(() => {
      document.adoptedStyleSheets = [];
    });
    return png;
  };

  const poster: Frame = { ...now, caption: "Comment on a page. Your agent fixes it." };
  let dana!: Page;
  // Here both comments are on the screen.
  const SCROLL = 230;

  const save = (name: string, png: Buffer) => writeFileSync(join(OUT, name), png);
  const toastIsGone = (page: Page) => page.clock.runFor(5000);
  const scrollTo = (page: Page, y: number) =>
    e2e.artifactRoot(page).evaluate((_, top) => window.scrollTo(0, top), y);

  const ANSWER = {
    dana: "It is optional now, and the field says so.",
    marek: "The next working day, if you order by 14:00. The page says it now.",
  };
  let lines: string[] = [];

  const STORY: [caption: string, play: () => Promise<void>][] = [
    [
      "Your agent publishes a page",
      async () => {
        terminal(prompt());
        dissolve();
        hold(0.3);
        agent<{ slug: string; url: string; version: number }>(
          [],
          "af POST /api/artifacts checkout",
          ({ slug, url, version }) => {
            variables.SLUG = slug;
            variables.LINK = url;
            return `{\n  …\n  "url": <b>${json(url)}</b>,\n  "version": ${version},\n  …\n}`;
          },
        );
        hold(1.7);
      },
    ],
    [
      "Reviewers comment right on it",
      async () => {
        dana = await visit("Dana’s browser", variables.LINK);
        await look(dana);
        now.pointer = { x: 700, y: 560 };
        dissolve();
        hold(0.3);
        await click(dana, e2e.launcher(dana));
        await look(dana);
        hold(0.3);
        await click(dana, artifact(dana).getByRole("menuitem", { name: "Create new annotation" }));
        await look(dana);
        const { x, y, width, height } = await boxOf(artifact(dana).getByLabel("Phone"));
        const from = { x: x - 8, y: y - 34 };
        move(0.7, { pointer: from, camera: PHONE });
        // Any further and the mark leaves its section, and the comment loses the anchor.
        await draw(dana, from, { x: x + width, y: y + height });
        await e2e.giveName(dana, "Dana");
        await look(dana);
        hold(0.3);
        await click(dana, e2e.form(dana).getByRole("button", { name: "Question" }), 0.5);
        await e2e.formText(dana).focus();
        await look(dana);
        hold(0.2);
        await type(dana, QUESTION.dana);
        hold(0.6);
        await click(dana, e2e.form(dana).getByRole("button", { name: "Send" }), 0.5);
        await pins(dana).waitFor();
        await toastIsGone(dana);
        await look(dana);
        hold(1);
      },
    ],
    [
      "No account, just the link",
      async () => {
        const marek = await visit("Marek’s browser", variables.LINK);
        await pins(marek).waitFor();
        await scrollTo(marek, SCROLL);
        await e2e.chooseFromMenu(marek, "Create new annotation");
        const { x, y, width, height } = await boxOf(artifact(marek).locator("label", { hasText: "Express" }));
        const from = { x: x + 40, y: y + 6 };
        now.camera = EXPRESS;
        now.pointer = { x: from.x + 120, y: from.y - 90 };
        await look(marek);
        dissolve();
        hold(0.2);
        move(0.4, { pointer: from });
        await draw(marek, from, { x: x + width - 6, y: y + height - 6 });
        await look(marek);
        hold(0.4);
        await type(marek, "Marek", 1);
        hold(0.5);
        await click(marek, e2e.nameDialog(marek).getByRole("button", { name: "Save" }), 0.5);
        await e2e.form(marek).getByRole("button", { name: "Question" }).click();
        await e2e.formText(marek).focus();
        await look(marek);
        hold(0.2);
        await type(marek, QUESTION.marek, 3);
        hold(0.5);
        await click(marek, e2e.form(marek).getByRole("button", { name: "Send" }), 0.5);
        await pins(marek, QUESTION.marek).waitFor();
        // The newest comment becomes number 1 only with the next refresh.
        await e2e.nextPoll(marek, e2e.LIST);
        await look(marek);
        hold(0.3);
        move(0.7, { camera: HOME });
        hold(1.3);
        await marek.context().close();
        await scrollTo(dana, SCROLL);
        await e2e.nextPoll(dana, e2e.LIST);
        await pins(dana, QUESTION.marek).waitFor();
        await dana.setViewportSize({ ...APP, width: 900 });
        await scrollTo(dana, SCROLL - 15);
        await toastIsGone(dana);
        const pin = await middle(pins(dana, "phone"));
        await dana.mouse.move(pin.x, pin.y);
        save("review.png", await settledShot(dana));
        await dana.setViewportSize(APP);
        await scrollTo(dana, SCROLL);
        await dana.mouse.move(700, 400);
      },
    ],
    [
      "The agent reads the comments",
      async () => {
        now.pointer = null;
        now.camera = HOME;
        terminal(prompt());
        dissolve();
        hold(0.3);
        type Items = {
          items: { id: string; author: string; message: string; element: { anchor: string } }[];
        };
        lines = agent<Items>([], 'af GET "/api/artifacts/$SLUG/feedback?status=open"', ({ items }) => {
          [variables.DANA, variables.MAREK] = items.map(({ id }) => id);
          const comments = items.map(
            ({ author, message, element }) =>
              `  { … "author": ${json(author)},\n    "message": <b>${json(message)}</b>,\n    "element": { … "anchor": ${json(element.anchor)} }, … }`,
          );
          return `{ "items": [\n${comments.join(",\n")}\n], … }`;
        });
        hold(2.2);
      },
    ],
    [
      "…fixes, and publishes again",
      async () => {
        cpSync("examples/demo-v2", join(work, "checkout"), { recursive: true });
        lines = agent<{ version: number }>(
          lines,
          'af POST "/api/artifacts/$SLUG/versions?base=1" checkout',
          ({ version }) => `{ … <b>"version": ${version}</b>, … }`,
        );
        hold(1.5);
        const answer = run(reply("DANA", ANSWER.dana));
        lines.push(prompt(reply("DANA", ANSWER.dana)), `{ … "team": ${answer.team}, … }`);
        run(reply("MAREK", ANSWER.marek));
      },
    ],
    [
      "Comments move along",
      async () => {
        await look(dana);
        now.camera = TOP;
        now.pointer = { x: 760, y: 330 };
        dissolve();
        hold(0.4);
        await e2e.nextPoll(dana, e2e.LATEST);
        const load = dana.getByRole("button", { name: "Load" });
        await load.waitFor();
        await look(dana);
        hold(0.9);
        await click(dana, load, 0.7);
        await e2e.widgetIsThere(dana);
        await scrollTo(dana, SCROLL);
        await pins(dana, QUESTION.marek).waitFor();
        await look(dana);
        dissolve();
        hold(1.3);
        move(0.7, { camera: HOME, pointer: { x: 740, y: 330 } });
        hold(1.2);
        save("versions.png", await versionList());
      },
    ],
    [
      "Answered and resolved",
      async () => {
        await click(dana, pins(dana, "phone"));
        const card = e2e.cards(dana).filter({ hasText: "phone" });
        const target = await middle(card);
        await dana.mouse.move(target.x, target.y);
        await look(dana);
        dissolve();
        await click(dana, card, 0.6);
        await e2e.threadIsReady(dana);
        await look(dana);
        dissolve();
        move(0.7, { camera: TOP, pointer: { x: 700, y: 600 } });
        hold(1.5);
        const { status } = run(resolve("DANA"));
        lines.push("…", prompt(resolve("DANA")), `{ … "status": ${json(status)}, … }`, "…");
        run(resolve("MAREK"));
        await e2e.nextPoll(dana, e2e.LIST);
        await e2e.thread(dana).getByRole("button", { name: "Reopen" }).waitFor();
        await look(dana);
        dissolve();
        hold(2.2);
        poster.picture = now.picture;
        poster.camera = now.camera;
        save("thread.png", await settledShot(dana, closeUp(562)));
      },
    ],
  ];

  mkdirSync(OUT, { recursive: true });
  for (let i = 0; i < 1.5 * FPS; i++) frames.push(poster);
  for (const [caption, play] of STORY) {
    now.caption = caption;
    const from = frames.length;
    await play();
    console.log(`${(from / FPS).toFixed(1)} s  ${caption}`);
  }

  const stage = await browser.newPage({
    viewport: { width: STAGE.width, height: STAGE.height },
    deviceScaleFactor: 2,
  });
  await stage.setContent(STAGE_HTML);
  const drawn = new Map<string, Buffer>();
  const pngs = new Map<Frame, Buffer>();
  let at = 0;
  for (const frame of frames) {
    const { fade, ...rest } = frame;
    const key = JSON.stringify(rest);
    let png = fade ? undefined : drawn.get(key);
    if (!png) {
      const ghost = fade && { left: fade.left, image: dataUrl(pngs.get(fade.from) as Buffer) };
      await stage.evaluate(paint, { ...rest, ghost, scale: STAGE.width });
      png = await stage.screenshot();
      if (!fade) drawn.set(key, png);
    }
    pngs.set(frame, png);
    writeFileSync(join(work, `${String(at++).padStart(4, "0")}.png`), png);
  }
  now.pointer = null;
  terminal(...lines);
  await stage.evaluate(paint, { ...now, scale: STAGE.width });
  await stage.evaluate(() => document.body.classList.add("still"));
  save("agent.png", await stage.screenshot({ fullPage: true }));

  const gif = join(OUT, "loop.gif");
  const filter =
    "scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  const input = ["-framerate", String(FPS), "-i", join(work, "%04d.png")];
  execFileSync("ffmpeg", ["-v", "error", "-y", ...input, "-filter_complex", filter, gif]);
  console.log(`loop.gif: ${(frames.length / FPS).toFixed(1)} s, ${Math.round(statSync(gif).size / 1000)} kB`);
} finally {
  await browser?.close();
  stop();
}

async function paint(
  frame: Omit<Frame, "fade"> & { ghost?: { left: number; image: string }; scale: number },
) {
  const get = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
  const { picture, camera, pointer, pressed, caption, ghost } = frame;
  const scale = frame.scale / camera.width;
  document.body.className = picture.terminal === undefined ? "" : "dark";
  get("who").textContent = picture.who;
  get("url").textContent = picture.url?.replace(/^http:\/\/|#.*/g, "") ?? "";
  get("caption").textContent = caption;
  get("terminal").innerHTML = picture.terminal ?? "";
  const image = get<HTMLImageElement>("image");
  image.hidden = !picture.image;
  image.style.transform = `scale(${scale}) translate(${-camera.x}px, ${-camera.y}px)`;
  const arrow = get("pointer");
  arrow.style.display = pointer ? "" : "none";
  if (pointer)
    arrow.style.transform = `translate(${(pointer.x - camera.x) * scale}px, ${(pointer.y - camera.y) * scale}px) scale(${pressed ? 0.82 : 1})`;
  const veil = get<HTMLImageElement>("ghost");
  veil.hidden = !ghost;
  veil.style.opacity = String(ghost?.left ?? 0);
  for (const [target, src] of [
    [image, picture.image],
    [veil, ghost?.image],
  ] as const) {
    if (!src || target.src === src) continue;
    target.src = src;
    await target.decode();
  }
}
