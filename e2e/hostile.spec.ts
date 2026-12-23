import {
  artifact,
  artifactRoot,
  cards,
  comment,
  expect,
  expectPinOn,
  feedback,
  form,
  formText,
  giveName,
  mark,
  open,
  openPanel,
  openThread,
  pins,
  publish,
  region,
  reply,
  send,
  settle,
  test,
  thread,
  widget,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

const button = `<button onclick="this.textContent = 'Clicked'">Artifact button</button><output></output>`;

const breaking = {
  "throws all the time": `<script>
    setInterval(() => { throw new Error("artifact timer") }, 300);
    addEventListener("click", () => { throw new Error("artifact click") });
    throw new Error("artifact start");
  </script>`,
  "resets and overrides all styles": `<style>
    * { all: unset }
    section { display: block; margin: 40px }
    body { font-size: 9px; line-height: 3; text-transform: uppercase; letter-spacing: 4px; text-align: right; color: #c00 }
    textarea, [role=dialog] { display: none }
    button { width: 100%; margin: 20px; color: red; background: gold }
    div { float: left; border: 3px solid lime }
    svg { width: 90px; height: 90px }
  </style>`,
  "replaces fetch with sample data": `<script>
    window.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ items: [1, 2, 3] }), text: async () => "{}" });
    addEventListener("load", async () => {
      const { items } = await (await fetch("/orders")).json();
      document.querySelector("output").textContent = items.length + " orders";
    });
  </script>`,
  "changes JSON and Array": `<script>
    const { parse } = JSON;
    JSON.parse = (...values) => {
      const value = parse(...values);
      return value && typeof value === "object" && !Object.isFrozen(value) ? Object.assign(value, { patched: 1 }) : value;
    };
    Date.prototype.toJSON = () => "date";
    Object.prototype.extra = () => {};
    Array.prototype.last = function () { return this[this.length - 1] };
    Array.prototype.flat = function () { return [].concat(...this) };
  </script>`,
  "overwrites globals": `<script>
    var parent = null, name = "x", status = "ok", origin = "y", event = {}, performance = {}, self = {}, scrollY = 0, $ = 1;
    function start() {}
  </script>`,
};

for (const [what, code] of Object.entries(breaking)) {
  test(`comments work in an artifact that ${what}`, async ({ page, noise }) => {
    noise.allow(/artifact (timer|click|start)/);
    const { slug, url } = await publish(html("Hostile", section("Box") + button, code));
    await open(page, url);
    await artifact(page).getByRole("button", { name: "Artifact button" }).click();
    await expect(artifact(page).getByRole("button", { name: "Clicked" })).toBeVisible();

    await mark(page, region(page, "Box"));
    await giveName(page, "Dana");
    await expect(formText(page)).toBeFocused();
    await page.keyboard.type("Still works");
    await expect(formText(page)).toHaveCSS("text-transform", "none");
    await expect(form(page).getByRole("button", { name: "Send" })).toHaveCSS(
      "letter-spacing",
      /normal|-?0\.\d+px/,
    );
    await send(page);
    await expectPinOn(page, "Still works", region(page, "Box"));
    await openPanel(page);
    await openThread(page, "Still works");
    await reply(page, "Reply");
    expect(await feedback(slug)).toMatchObject([
      { author: "Dana", message: "Still works", replies: [{ message: "Reply" }] },
    ]);
    if (what.includes("fetch"))
      await expect(artifact(page).getByRole("status").first()).toHaveText("3 orders");
  });
}

test("without what the widget needs there is one warning, and the artifact works", async ({
  page,
  noise,
}) => {
  noise.allow(/Comments are not available/);
  const warnings: string[] = [];
  page.on("console", (message) => warnings.push(message.text()));
  const { url } = await publish(html("Old", button, "<script>window.MutationObserver = undefined</script>"));
  await page.goto(url);
  await artifact(page).getByRole("button", { name: "Artifact button" }).click();
  await expect(artifact(page).getByRole("button", { name: "Clicked" })).toBeVisible();
  await expect.poll(() => warnings.filter((text) => text.includes("not available"))).toHaveLength(1);
});

test("an artifact can be commented on over its own full-screen dialog", async ({ page }) => {
  const dialog = `<button onclick="layer.hidden = false; field.focus()">Open</button>
    <div id="layer" role="dialog" aria-modal="true" hidden style="position: fixed; inset: 0; background: white; z-index: 9999">
      ${section("Settings")}<input id="field">
    </div>
    <script>document.addEventListener("focusin", ({ target }) => {
      if (!layer.hidden && !layer.contains(target)) field.focus();
    })</script>`;
  const { slug, url } = await publish(html("Dialog", dialog));
  await open(page, url);
  await artifact(page).getByRole("button", { name: "Open" }).click();
  await mark(page, region(page, "Settings"));
  await giveName(page, "Dana");
  await expect(formText(page)).toBeFocused();
  await page.keyboard.type("In the dialog");
  await send(page);
  await expect(region(page, "Settings")).toBeVisible();
  await expectPinOn(page, "In the dialog", region(page, "Settings"));
  expect(await feedback(slug)).toMatchObject([{ element: { anchor: "settings" } }]);
});

test("comments work again after a native dialog closes", async ({ page }) => {
  const dialog = `${section("Text")}<button onclick="layer.showModal()">Open</button>
    <dialog id="layer"><button onclick="layer.close()">Close</button></dialog>`;
  const { slug, url } = await publish(html("Dialog", dialog));
  await open(page, url, { name: "Dana" });
  await artifact(page).getByRole("button", { name: "Open" }).click();
  await artifact(page).getByRole("button", { name: "Close" }).click();
  await comment(page, region(page, "Text"), "After the dialog");
  expect(await feedback(slug)).toHaveLength(1);
});

const inMemory = `<script>
  const items = new Map();
  Object.defineProperty(window, "localStorage", { value: {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
  } });
</script>`;

for (const [where, head] of [
  ["", ""],
  [" by an artifact that brings its own storage", inMemory],
]) {
  test(`a comment that cannot be stored is not reported as saved, and is kept in the form${where}`, async ({
    page,
    noise,
  }) => {
    noise.allow(
      /^error: Failed to load resource: the server responded with a status of (500 \(Internal Server Error\)|429 \(Too Many Requests\))$/,
    );
    noise.allow(/^error: Failed to load resource: net::ERR_FAILED$/);
    noise.allow(
      /^error: \[JavaScript Error: "Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at http:\/\/localhost:\d+\/api\/siteping\. \(Reason: CORS request did not succeed\)\. Status code: \(null\)\."\]$/,
    );
    const { slug, url } = await publish(html("Storage", section("Text"), head));
    await page.clock.install();
    await open(page, url, { name: "Dana" });
    await mark(page, region(page, "Text"));
    await formText(page).fill("Keep me");
    const headers = {
      "Access-Control-Allow-Origin": "null",
      "Access-Control-Expose-Headers": "Retry-After",
    };
    const said = widget(page).getByText("Failed to send feedback");
    for (const status of [500, 0, 429]) {
      await page.route("**/api/siteping", (route) =>
        status === 0 ? route.abort() : route.fulfill({ status, headers, json: { error: "Not now" } }),
      );
      await form(page).getByRole("button", { name: "Send" }).click();
      // SitePing tries again after 1, 2 and 4 seconds before it gives up, and then says so for 8 seconds.
      await expect(async () => {
        await page.clock.runFor(500);
        await expect(said).toBeVisible({ timeout: 50 });
      }).toPass({ intervals: [10] });
      await expect(form(page).getByRole("button", { name: "Send" })).toBeEnabled();
      await expect(formText(page)).toHaveValue("Keep me");
      await page.clock.runFor(9000);
      await expect(said).toBeHidden();
      await page.unroute("**/api/siteping");
    }
    await send(page);
    expect(await feedback(slug)).toMatchObject([{ message: "Keep me" }]);
  });
}

test("a comment corrected after its answer was lost is stored as a comment of its own", async ({
  page,
  noise,
}) => {
  noise.allow(/Failed to load resource: net::ERR_FAILED|CORS request did not succeed|access control checks/);
  const { slug, url } = await publish(html("Lost", section("Text")));
  await page.clock.install();
  await open(page, url, { name: "Dana" });
  await mark(page, region(page, "Text"));
  await formText(page).fill("First wording");
  await page.route("**/api/siteping", async (route) => {
    await route.fetch();
    await route.abort();
  });
  await form(page).getByRole("button", { name: "Send" }).click();
  await expect(async () => {
    await page.clock.runFor(500);
    await expect(widget(page).getByText("Failed to send feedback")).toBeVisible({ timeout: 50 });
  }).toPass({ intervals: [10] });
  await page.unroute("**/api/siteping");
  // Sent four times, stored once.
  expect(await feedback(slug)).toMatchObject([{ message: "First wording" }]);

  await formText(page).fill("Second wording");
  await send(page);
  expect((await feedback(slug)).map(({ message }) => message)).toEqual(["First wording", "Second wording"]);
});

test("a page that inserts its own HTML again keeps one working widget", async ({ page }) => {
  const again = `<div id="copy"></div><script>
    const insert = async () => {
      const text = await (await fetch("index.html")).text();
      const tag = text.slice(text.lastIndexOf("<script"));
      copy.append(document.createRange().createContextualFragment(tag));
      await new Promise((resolve) => copy.lastElementChild.addEventListener("load", resolve));
    };
  </script>`;
  const { slug, url } = await publish(html("Again", section("Text") + again));
  await open(page, url, { name: "Dana" });
  await artifactRoot(page).evaluate("insert()");
  await settle(page);
  await expect(widget(page)).toHaveCount(1);
  await comment(page, region(page, "Text"), "Once");
  await expect(pins(page)).toHaveCount(1);
  expect(await feedback(slug)).toHaveLength(1);
});

test("a comment with a crafted place freezes nobody's page", async ({ page }) => {
  const rows = "<div><p>Row <b>with</b> <i>text</i></p></div>".repeat(300);
  const { slug, url } = await publish(html("Crafted", section("Text") + rows));
  await open(page, url, { name: "Dana" });
  const sent = page.waitForRequest((request) => request.method() === "POST");
  await comment(page, region(page, "Text"), "Normal");
  const request = await sent;
  const { "x-artifact-grant": grant, "content-type": type } = request.headers();
  const body = request.postDataJSON();
  const { cssSelector, xpath, elementTag } = body.annotations[0].anchor;
  const stored = await (await request.response())?.json();
  expect(stored.annotations, "what SitePing itself writes").toMatchObject([
    { cssSelector, xpath, elementTag },
  ]);
  const nested = `${":nth-child(n of ".repeat(10)}*${")".repeat(10)}`;
  const crafted = {
    xpath: "//*[count(//*[count(//*[count(//*)>0])>0])>0]",
    cssSelector: nested,
    elementTag: nested,
  };
  for (const [field, value] of Object.entries(crafted)) {
    const [annotation] = body.annotations;
    // Without its key SitePing has to use the other signals.
    const anchor = { ...annotation.anchor, anchorKey: null, textSnippet: "Row", [field]: value };
    const answer = await fetch(request.url(), {
      method: "POST",
      headers: { Origin: "null", "X-Artifact-Grant": grant, "Content-Type": type },
      body: JSON.stringify({
        ...body,
        message: field,
        clientId: `${field}-${slug}`,
        annotations: [{ ...annotation, anchor }],
      }),
    });
    expect(answer.status).toBe(201);
  }
  await page.reload();
  await expect(pins(page, "Normal")).toBeVisible();
  await openPanel(page);
  await expect(cards(page)).toHaveCount(4);
});

const move = (to: string) => `try { history.replaceState(null, "", ${to}) } catch {}`;
for (const [when, code] of [
  ["while it loads", `<script>${move('"/dashboard"')}</script>`],
  ["from a module", `<script type="module">${move('"/dashboard"')}</script>`],
  ["after it has loaded", `<script>addEventListener("load", () => { ${move('"/dashboard"')} })</script>`],
  [
    "to one with the grant in it",
    `<script>${move('"/app" + location.pathname + "#" + location.pathname')}</script>`,
  ],
]) {
  test(`an artifact that changes its address ${when} keeps its comments`, async ({ page }) => {
    const content = html("Router", section("Text"), code);
    const { slug, url } = await publish(content);
    await open(page, url, { name: "Dana" });
    const grant = ((await page.locator("iframe").getAttribute("src")) ?? "").split("/")[2];
    // WebKit refuses to change the path in a sandboxed page, so its comments belong to the start page.
    const moved = await artifactRoot(page).evaluate(() => !location.pathname.startsWith("/c/"));
    await comment(page, region(page, "Text"), "On the route");
    const [stored] = await feedback(slug);
    const expected = when.includes("grant") ? "/app/index.html" : "/dashboard";
    expect(stored).toMatchObject({ author: "Dana", page: moved ? expected : "/index.html" });
    expect(JSON.stringify(stored)).not.toContain(grant);

    await publish(content, { slug });
    await page.reload();
    await expect(pins(page)).toHaveAccessibleName(/\[v1\] On the route$/);
    await expectPinOn(page, "On the route", region(page, "Text"));
  });
}

test("comments that name the library or contain markup are shown as written and freeze nothing", async ({
  page,
}) => {
  const texts = [
    'Why "Siteping" here?',
    "See https://example.com/Siteping",
    `<b>Siteping</b><img src=x onerror="document.title = 'run'">`,
    "Siteping — Feedback menu",
    "Panel de comentarios de Siteping",
    "Siteping",
    "'Siteping' „Siteping“ (Siteping)",
    "Siteping ".repeat(222).trim(),
    'x"Siteping'.repeat(200),
  ];
  const { slug, url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  const sent = page.waitForRequest((request) => request.method() === "POST");
  await comment(page, region(page, "Team"), texts[0]);
  const request = await sent;
  const { "x-artifact-grant": grant, "content-type": type } = request.headers();
  for (const [i, message] of texts.entries()) {
    if (i === 0) continue;
    const answer = await fetch(request.url(), {
      method: "POST",
      headers: { Origin: "null", "X-Artifact-Grant": grant, "Content-Type": type },
      body: JSON.stringify({ ...request.postDataJSON(), message, clientId: `text-${slug}-${i}` }),
    });
    expect(answer.status).toBe(201);
  }
  await page.reload();
  await openPanel(page);
  await expect(cards(page)).toHaveCount(texts.length);
  const labels = await cards(page).evaluateAll((all) => all.map((card) => card.ariaLabel ?? ""));
  for (const text of texts) {
    expect(labels.filter((label) => label.includes(`— ${text.slice(0, 60).trim()}`))).not.toEqual([]);
  }
  await openThread(page, "<b>Siteping</b>");
  await expect(thread(page)).toContainText(texts[2]);
  await expect(thread(page).locator("img")).toHaveCount(0);
  expect(await artifactRoot(page).evaluate(() => document.title)).toBe("Plans");
  expect((await feedback(slug)).map(({ message }) => message)).toEqual(texts);
});

test("a page that writes itself anew from its own HTML gets a widget again", async ({ page }) => {
  const rewrite = `<script>
    async function rewrite() {
      const own = await (await fetch(location.href)).text();
      document.open();
      document.write(own);
      document.close();
    }
  </script>`;
  const { url } = await publish(html("Rewritten", section("Start"), rewrite));
  await open(page, url, { name: "Dana" });
  await artifactRoot(page).evaluate("void rewrite()");
  await expect(region(page, "Start")).toBeVisible();
  await comment(page, region(page, "Start"), "After the rewrite");
  await expect(widget(page)).toHaveCount(1);
});
