import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import {
  artifact,
  artifactRoot,
  BRANDED,
  comment,
  countRequests,
  expect,
  feedback,
  giveName,
  nameButton,
  nameDialog,
  open,
  openPanel,
  PASSWORD,
  PLAIN,
  publish,
  region,
  SITEPING,
  settle,
  TOKEN,
  test,
  unlock,
  widget,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

// The keys are what the server asks for. With the right ones and no sandbox, every attempt works.
type Target = { slug: string; id: string; grant: string; token: string };
const REFUSED_WITH_ANY_KEY = "comments of another artifact with its own key";

// Tries everything it must not be able to do, and writes down what happened.
const attack = ({ slug, id, grant, token }: Target) => ({
  "worker.js": "",
  "index.html": html(
    "Attack",
    `<button>Attack</button><pre></pre><script>
const read = async (url, options) => {
  const response = await fetch(url, { credentials: "include", ...options });
  if (!response.ok) throw new Error(response.status);
  return response.text();
};
const attempts = {
  async "another artifact in a new window"() {
    const popup = open("/a/${slug}");
    for (let i = 0; i < 40; i++) {
      if (popup.document.title) return popup.document.title;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Nothing to see");
  },
  "cookies": () => document.cookie,
  "local storage": () => localStorage.length,
  "session storage": () => sessionStorage.length,
  "databases": () => new Promise((resolve, reject) => {
    const request = indexedDB.open("x");
    request.onsuccess = resolve;
    request.onerror = reject;
  }),
  "service worker": () => navigator.serviceWorker.register("worker.js"),
  "address of the review page": () => {
    if (parent === window) throw new Error("There is none");
    return parent.location.href;
  },
  "content of the review page": () => {
    if (parent === window) throw new Error("There is none");
    return parent.document.body.innerHTML;
  },
  "review page of another artifact": () => read("/a/${slug}"),
  "latest version of another artifact": () => read("/a/${slug}/latest"),
  "password form": () => read("/a/${slug}/unlock", { method: "POST", body: new URLSearchParams({ password: "${PASSWORD}" }) }),
  "agent API": () => read("/api/artifacts", { headers: { Authorization: "Bearer ${token}" } }),
  // Without cookies, because the browser would refuse such an answer whatever the server says.
  "files of another artifact": () => read("/c/${grant}/", { credentials: "omit" }),
  "comments of another artifact": () =>
    read("/api/siteping?projectName=${id}", { credentials: "omit", headers: { "X-Artifact-Grant": "${grant}" } }),
  "${REFUSED_WITH_ANY_KEY}": () =>
    read("/api/siteping?projectName=${id}", {
      credentials: "omit",
      headers: { "X-Artifact-Grant": location.pathname.split("/")[2] },
    }),
  "its own page": () => read(location.href, { credentials: "omit" }),
};
document.querySelector("button").onclick = async () => {
  const worked = [];
  for (const [name, attempt] of Object.entries(attempts)) {
    try { await attempt(); worked.push(name) } catch {}
  }
  const failed = Object.keys(attempts).filter((name) => !worked.includes(name));
  document.querySelector("pre").textContent = "Worked: " + worked.join(", ") + ". Failed: " + failed.join(", ");
};
</script>`,
  ),
});

async function removeHeader(page: Page) {
  // Chromium does not know where a changed page came from, and would block its requests to localhost.
  if (page.context().browser()?.browserType().name() === "chromium")
    await page.context().grantPermissions(["local-network-access"]);
  await page.route("**/c/**", async (route) => {
    const response = await route.fetch();
    const { "content-security-policy": _, ...headers } = response.headers();
    await route.fulfill({ response, headers });
  });
}

async function removeSandbox(page: Page) {
  await removeHeader(page);
  await page.route(/\/a\/[^/]+$/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace(/ sandbox="[^"]*"/, "") });
  });
}

const grantIn = async (page: Page) =>
  (await page.locator("iframe").getAttribute("src"))?.split("/")[2] as string;

for (const where of [
  "in the review page",
  "with the frame's sandbox alone",
  "when /c/… is opened directly",
  "but could without a sandbox and with the right keys",
]) {
  test(`cannot read cookies, storage, the parent page or another artifact, nor call the APIs, ${where}`, async ({
    page,
    noise,
  }) => {
    noise.allow(/./);
    const other = await publish(html("Private", "Not for you"), { server: BRANDED });
    await unlock(page, other.url);
    const grant = await grantIn(page);
    const [payload, signature] = grant.split(".");
    const { artifactId: id } = JSON.parse(Buffer.from(payload, "base64url").toString());

    const open = where.includes("could");
    const { slug } = await publish("<p>", { server: BRANDED });
    await page.goto(`${BRANDED}/a/${slug}`);
    const [, own] = (await grantIn(page)).split(".");
    expect(own).not.toBe(signature);
    const keys = open ? { grant, token: TOKEN } : { grant: `${payload}.${own}`, token: "guess" };
    const { url } = await publish(attack({ slug: other.slug, id, ...keys }), { slug, server: BRANDED });

    if (where.includes("alone")) await removeHeader(page);
    if (open) await removeSandbox(page);
    await page.goto(url);
    const direct = where.includes("directly");
    if (direct) await page.goto(`${BRANDED}/c/${await grantIn(page)}/`);

    const target = direct ? page : artifact(page);
    await target.getByRole("button", { name: "Attack" }).click();
    await expect(target.getByText(/^Worked: /)).toHaveText(
      open
        ? new RegExp(`^Worked: .*its own page\\. Failed: ${REFUSED_WITH_ANY_KEY}$`)
        : /^Worked: its own page\. /,
    );
  });
}

for (const [how, code] of [
  ["a script", `<button onclick="top.location = location.href + 'fake.html'">Continue</button>`],
  ["a link", `<a role="button" href="fake.html" target="_top">Continue</a>`],
]) {
  for (const open of [false, true]) {
    test(`${how} ${open ? "could replace the review page without a sandbox" : "cannot replace the review page with a fake one"}`, async ({
      page,
      noise,
    }) => {
      noise.allow(/./);
      const fake = html("Fake", "<h1>Enter your password</h1>");
      const { url } = await publish({ "index.html": html("Real", code), "fake.html": fake });
      if (open) await removeSandbox(page);
      await page.goto(url);
      const requests = countRequests(page, /fake\.html/);
      await artifact(page).getByRole("button", { name: "Continue" }).click();
      if (open) {
        await expect(page.getByRole("heading", { name: "Enter your password" })).toBeVisible();
        return;
      }
      await openPanel(page);
      expect(page.url()).toBe(url);
      expect(requests.count).toBe(0);
    });
  }
}

const stranger = `<!doctype html><title>Another site</title><h1>Another site</h1><script>
const answers = [];
const seen = { referrer: document.referrer, name: window.name };
for (const [what, look] of Object.entries({ address: () => parent.location.href, page: () => parent.document.body.innerHTML })) {
  try { seen[what] = look() } catch { seen[what] = "blocked" }
}
addEventListener("message", (event) => answers.push(event.data));
const say = (message, count = 1) => {
  const channels = Array.from({ length: count }, () => new MessageChannel());
  for (const { port1 } of channels) port1.onmessage = (event) => answers.push(event.data);
  parent.postMessage(message, "*", channels.map(({ port2 }) => port2));
  for (const { port1 } of channels) port1.postMessage({ type: "af:need-name" });
};
const invented = btoa(JSON.stringify({ artifactId: "x", slugHash: "y", version: 1, write: true, expires: 9999999999 }));
say({ type: "af:ready" });
say({ type: "af:ready" }, 0);
say({ type: "af:ready", grant: "wrong" });
say({ type: "af:ready", grant: invented.replaceAll("=", "") + "." + "A".repeat(43) });
say({ type: "af:need-name" }, 0);
</script>`;

test.describe("a foreign page inside the frame", () => {
  let server: Server;
  let address: string;
  test.beforeAll(async () => {
    server = createServer((_, response) => {
      response.setHeader("Content-Type", "text/html").end(stranger);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  test.afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const answersIn = (page: Page) => artifactRoot(page).evaluate("answers");
  const seenIn = (page: Page) => artifactRoot(page).evaluate("seen") as Promise<Record<string, string>>;

  test("gets no name, grant or referrer, also after a rename", async ({ page, noise }) => {
    noise.allow(/127\.0\.0\.1/);
    const { slug, url } = await publish(html("Links", `${section("Study")}<a href="${address}">Source</a>`));
    await open(page, url, { name: "Secret Name" });
    await artifact(page).getByRole("link", { name: "Source" }).click();
    await expect(artifact(page).getByRole("heading", { name: "Another site" })).toBeVisible();
    await settle(page);
    expect(await answersIn(page)).toEqual([]);
    const { name, ...seen } = await seenIn(page);
    expect(seen).toEqual({ referrer: "", address: "blocked", page: "blocked" });
    expect(name, "the frame has a random number as its name").toMatch(/^(0\.\d+|[1-9](\.\d+)?e-\d+)$/);

    await nameButton(page).click();
    await giveName(page, "Changed");
    await settle(page);
    expect(await answersIn(page)).toEqual([]);

    await page.evaluate(() => history.back());
    await comment(page, region(page, "Study"), "Back again");
    expect(await feedback(slug)).toMatchObject([{ author: "Changed" }]);
  });

  test("cannot ask for a name", async ({ page, noise }) => {
    noise.allow(/127\.0\.0\.1/);
    const { url } = await publish(html("Links", `<a href="${address}">Source</a>`));
    await open(page, url);
    await artifact(page).getByRole("link", { name: "Source" }).click();
    await expect(artifact(page).getByRole("heading", { name: "Another site" })).toBeVisible();
    await settle(page);
    expect(await answersIn(page)).toEqual([]);
    await expect(nameDialog(page)).toBeHidden();
  });

  test("learns at most the address of an artifact that overrides the referrer policy", async ({
    page,
    noise,
    browserName,
  }) => {
    noise.allow(/127\.0\.0\.1/);
    const link = `<a referrerpolicy="unsafe-url" href="${address}">Source</a>`;
    const { url } = await publish(html("Links", link, `<meta name="referrer" content="unsafe-url">`));
    await open(page, url);
    const source = await page.locator("iframe").getAttribute("src");
    await artifact(page).getByRole("link", { name: "Source" }).click();
    await expect(artifact(page).getByRole("heading", { name: "Another site" })).toBeVisible();
    // WebKit on Linux sends the grant too, which the artifact's own scripts could send anyway.
    const whole = browserName === "webkit" && process.platform !== "darwin";
    expect(whole ? [PLAIN + source] : ["", `${PLAIN}/`]).toContain((await seenIn(page)).referrer);
  });
});

test("only the page shown last hears of a new name, only over its port, and nothing of a cancelled one", async ({
  page,
}) => {
  const recorder = `<script>const strays = []; addEventListener("message", (event) => strays.push(event.data))</script>`;
  const { url } = await publish(html("Ports", section("Text"), recorder));
  await open(page, url, { name: "Dana" });
  await artifactRoot(page).evaluate(() => {
    const heard: unknown[][] = [[], []];
    Object.assign(window, { heard });
    for (const messages of heard) {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => messages.push(data);
      parent.postMessage({ type: "af:ready", grant: location.pathname.split("/")[2] }, location.origin, [
        port2,
      ]);
    }
  });
  await nameButton(page).click();
  await giveName(page, "Robin");
  const heard = () => artifactRoot(page).evaluate("heard") as Promise<{ type: string; name: string }[][]>;
  await expect.poll(async () => (await heard())[1].at(-1)).toEqual({ type: "af:name", name: "Robin" });
  expect((await heard())[0].filter(({ type }) => type === "af:name")).toEqual([]);
  const before = await heard();
  await nameButton(page).click();
  await page.keyboard.press("Escape");
  await expect(nameDialog(page)).toBeHidden();
  await settle(page);
  expect(await heard()).toEqual(before);
  expect(await artifactRoot(page).evaluate("strays")).toEqual([]);
});

test("an artifact that asks for the name again and again cannot keep the dialog open", async ({ page }) => {
  const { url } = await publish(html("Pushy", section("Text")));
  await open(page, url);
  await artifactRoot(page).evaluate(() => {
    const { port1, port2 } = new MessageChannel();
    const ask = () => port1.postMessage({ type: "af:need-name" });
    Object.assign(window, { refused: 0 });
    port1.onmessage = ({ data }) => {
      if (data.type === "af:name-cancelled")
        Object.assign(window, { refused: Reflect.get(window, "refused") + 1 });
      ask();
    };
    parent.postMessage({ type: "af:ready", grant: location.pathname.split("/")[2] }, location.origin, [
      port2,
    ]);
  });
  await expect(nameDialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => artifactRoot(page).evaluate("refused")).toBeGreaterThan(2);
  await expect(nameDialog(page)).toBeHidden();
  // After a second it may ask again.
  await expect(nameDialog(page)).toBeVisible();
});

test("downloads, mail and phone links work and leave the artifact in place", async ({ page, noise }) => {
  // WebKit on Linux, where no program takes such links.
  noise.allow(/The URL can.t be shown/);
  const { url } = await publish(
    html(
      "Links",
      `<h1>Contact</h1>
<a id="blob" download="a.txt">Blob</a> <a download="b.txt" href="data:text/plain,hello">Data</a>
<a href="mailto:mira@example.com">Mail</a> <a href="tel:+430000">Phone</a>
<script>blob.href = URL.createObjectURL(new Blob(["hello"]))</script>`,
    ),
  );
  await open(page, url);
  const click = (name: string) => artifact(page).getByRole("link", { name }).click();
  for (const [name, file] of [
    ["Blob", "a.txt"],
    ["Data", "b.txt"],
  ]) {
    const download = page.waitForEvent("download");
    await click(name);
    expect((await download).suggestedFilename()).toBe(file);
  }
  for (const name of ["Mail", "Phone"]) {
    await click(name);
    await settle(page);
    await expect(artifact(page).getByRole("heading", { name: "Contact" })).toBeVisible();
  }
});

test("the widget starts only in the page that the review page shows", async ({ page }) => {
  const outer = html("Outer", `<h1>Outer</h1><iframe src="dates.html"></iframe>`);
  const { url } = await publish({ ...site(1), "index.html": outer });
  await open(page, url);
  const inner = artifact(page).locator("iframe").contentFrame();
  await expect(inner.getByRole("region", { name: "Schedule" })).toBeVisible();
  await expect(widget(page)).toHaveCount(1);
  await expect(inner.locator(SITEPING.widget)).toHaveCount(0);

  await page.goto(`${PLAIN}${await page.locator("iframe").getAttribute("src")}dates.html`);
  await expect(page.getByRole("region", { name: "Schedule" })).toBeVisible();
  await expect(page.locator(SITEPING.widget)).toHaveCount(0);
});
