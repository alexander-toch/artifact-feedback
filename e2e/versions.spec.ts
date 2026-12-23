import { createHmac } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  api,
  artifact,
  cards,
  comment,
  countRequests,
  expect,
  feedback,
  LATEST,
  launcher,
  nextPoll,
  open,
  openPanel,
  openThread,
  PLAIN,
  panel,
  passTime,
  pins,
  publish,
  region,
  replies,
  reply,
  SECRET,
  settle,
  test,
  thread,
  widgetIsThere,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

const versionList = (page: Page) => page.getByRole("combobox", { name: "Version" });
// The label drawn over the native list.
const versionLabel = (page: Page) => page.locator(".versions .long");

async function expectVersion(page: Page, version: number) {
  await expect(versionList(page)).toHaveValue(String(version));
  await expect(versionLabel(page)).toHaveText(`Version ${version}`);
  await expect(region(page, `Text ${version}`)).toBeVisible();
  await widgetIsThere(page);
}

async function publishThree() {
  const { slug, url } = await publish(html("Report", section("Text 1")));
  await publish(html("Report", section("Text 2")), { slug });
  await publish(html("Report", section("Text 3")), { slug });
  return { slug, url };
}

test("older versions are read-only", async ({ page }) => {
  const { slug, url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Team"), "Too expensive?");
  await openPanel(page);
  await openThread(page, "Too expensive");
  await reply(page, "And per person?");
  await publish(site(2), { slug });

  await page.goto(`${url}?v=1`);
  await expect(page.getByText("Older version, read-only")).toBeVisible();
  await expect(pins(page)).toHaveAccessibleName(/Open — Too expensive\?$/);
  await launcher(page).click();
  await expect(artifact(page).getByRole("menuitem")).toHaveText(["Show sidebar", "Show or hide markers"]);
  await artifact(page).getByRole("menuitem", { name: "Show sidebar" }).click();

  await expect(cards(page).getByRole("button", { name: /Resolve|Delete/ })).toHaveCount(0);
  await cards(page).focus();
  for (const key of ["r", "d", "x"]) await page.keyboard.press(key);
  await page.keyboard.press("?");
  const help = panel(page).getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toContainText("Navigate feedback");
  await expect(help).not.toContainText(/Resolve|Delete|selection/);
  await page.keyboard.press("Escape");

  await openThread(page, "Too expensive");
  await expect(replies(page)).toHaveText(/And per person\?/);
  await expect(thread(page).getByRole("textbox")).toHaveCount(0);
  await expect(thread(page).getByRole("button", { name: /Resolve|Reopen|Delete|Send/ })).toHaveCount(0);
  expect(await feedback(slug)).toMatchObject([{ status: "open", replies: [{ message: "And per person?" }] }]);
});

test("a chosen version opens at once, and Back returns to the one before", async ({ page }) => {
  const { url } = await publishThree();
  await open(page, url);
  await versionList(page).selectOption("Version 1");
  await expect(page).toHaveURL(`${url}?v=1`);
  await expectVersion(page, 1);
  await page.goBack();
  await expectVersion(page, 3);
  await page.goForward();
  await versionList(page).selectOption("Version 3 (latest)");
  await expect(page).toHaveURL(url);
  await expectVersion(page, 3);
});

const frameUrl = (page: Page) => page.frames()[1].url();

// The bar, the frame and the widget agree, and a comment lands on this version.
async function expectWorking(page: Page, slug: string, version: number) {
  await expectVersion(page, version);
  expect(frameUrl(page)).toBe(PLAIN + (await page.locator("iframe").getAttribute("src")));
  await comment(page, region(page, `Text ${version}`), `On version ${version}`);
  expect((await feedback(slug)).at(-1)).toMatchObject({ version, message: `On version ${version}` });
}

const twoPages = (version: number) => ({
  "index.html": html("Report", `${section(`Text ${version}`)}<a href="more.html">More</a>`),
  "more.html": html("More", section("Details")),
});

test("Back after a publish shows the new version, also from the second page of the artifact", async ({
  page,
}) => {
  const { slug, url } = await publish(twoPages(1));
  await open(page, url, { name: "Dana" });
  await page.goto(`${PLAIN}/healthz`);
  await publish(twoPages(2), { slug });
  await page.goBack();
  await expectWorking(page, slug, 2);

  await artifact(page).getByRole("link", { name: "More" }).click();
  await expect(region(page, "Details")).toBeVisible();
  await widgetIsThere(page);
  await page.goto(`${PLAIN}/healthz`);
  await publish(twoPages(3), { slug });
  await page.goBack();
  await expectWorking(page, slug, 3);
  // This entry is from the visit before the publish.
  await page.evaluate(() => history.back());
  await settle(page);
  await expectWorking(page, slug, 3);
});

test("Back on the next day, when the grant is another one, shows the artifact with its comments", async ({
  page,
}) => {
  const { slug, url } = await publish(html("Report", section("Text 1")));
  await publish(html("Report", section("Text 2")), { slug });
  const yesterday = (_: string, body: string) => {
    const grant = JSON.parse(Buffer.from(body, "base64url").toString());
    const older = Buffer.from(JSON.stringify({ ...grant, expires: grant.expires - 86_400 }));
    const payload = older.toString("base64url");
    return `/c/${payload}.${createHmac("sha256", SECRET).update(`grant:${payload}`).digest("base64url")}/`;
  };
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(/\/c\/([\w-]+)\.[\w-]+\//, yesterday),
    });
  });
  await open(page, url, { name: "Dana" });
  const before = frameUrl(page);
  await expectVersion(page, 2);
  await page.unroute(url);
  await page.goto(`${PLAIN}/healthz`);
  await page.goBack();
  await expectWorking(page, slug, 2);
  expect(frameUrl(page)).not.toBe(before);
});

test("Back inside the artifact returns to its first page and loads it at most once", async ({ page }) => {
  const { url } = await publish(twoPages(1));
  await open(page, url, { name: "Dana" });
  await artifact(page).getByRole("link", { name: "More" }).click();
  await expect(region(page, "Details")).toBeVisible();
  await widgetIsThere(page);
  const shown: string[] = [];
  page.on("framenavigated", (frame) => shown.push(frame.url()));
  const requests = countRequests(page, /\/c\/[^/]+\/$/);
  await page.evaluate(() => history.back());
  await expect(region(page, "Text 1")).toBeVisible();
  await comment(page, region(page, "Text 1"), "Back again");
  expect(shown).toEqual([frameUrl(page)]);
  expect(requests.count).toBeLessThanOrEqual(1);
});

test("a version picked with a key waits for Enter", async ({ page }) => {
  const { url } = await publishThree();
  await open(page, `${url}?v=1`);
  await open(page, `${url}?v=2`);
  const requests = countRequests(page, /\/a\//);
  const pick = async () => {
    await versionList(page).focus();
    await page.keyboard.press("v");
    await expect(versionList(page)).not.toHaveValue("2");
    await expect(versionLabel(page)).not.toHaveText("Version 2");
  };

  await pick();
  await page.keyboard.press("Escape");
  await expectVersion(page, 2);
  await pick();
  await page.getByRole("heading", { name: "Report" }).click();
  await expectVersion(page, 2);
  expect(requests.count).toBe(0);

  await pick();
  await page.goBack();
  await expect(page).toHaveURL(`${url}?v=1`);
  await expectVersion(page, 1);
  await page.goForward();
  await expect(page).toHaveURL(`${url}?v=2`);
  await expectVersion(page, 2);

  await pick();
  const picked = await versionList(page).inputValue();
  await page.keyboard.press("Enter");
  await expectVersion(page, Number(picked));
});

test("with the arrow keys, a closed list waits and an opened one does not", async ({ page }) => {
  test.skip(process.platform === "darwin", "macOS shows a native menu that Playwright cannot operate");
  const { url } = await publishThree();
  await open(page, url);
  await versionList(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(versionLabel(page)).toHaveText("Version 2");
  await expect(page).toHaveURL(url);
  await page.keyboard.press("Enter");
  await expectVersion(page, 2);

  await versionList(page).click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expectVersion(page, 1);
});

test("a new version is announced, also after a failed request, and opens on Load", async ({
  page,
  noise,
}) => {
  noise.allow(/^error: Failed to load resource: net::ERR_FAILED$/);
  const { slug, url } = await publish(site(1));
  await page.clock.install();
  await open(page, url);
  await expect(versionList(page)).toHaveCount(0);
  await page.route(LATEST, (route) => route.abort());
  await nextPoll(page, LATEST);
  await page.unroute(LATEST);
  await publish(site(2), { slug });
  await nextPoll(page, LATEST);
  await expect(page.getByRole("status")).toHaveText("New version available");
  await page.getByRole("button", { name: "Load" }).click();
  await expect(region(page, "News")).toBeVisible();
  await expect(versionList(page)).toHaveValue("2");
});

for (const status of [401, 404]) {
  test(`the page stops asking for new versions after a ${status}`, async ({ page, noise }) => {
    noise.allow(/40[14]/);
    const { slug, url } = await publish(site(1));
    await page.clock.install();
    await open(page, url);
    if (status === 404) await api("DELETE", `/artifacts/${slug}`);
    else await page.route(LATEST, (route) => route.fulfill({ status, json: {} }));
    expect((await nextPoll(page, LATEST))?.status()).toBe(status);
    const requests = countRequests(page, LATEST);
    await passTime(page, 190);
    expect(requests.count).toBe(0);
    // After a 404 it depends on whether the widget has asked for its comments since.
    if (status === 401) await expect(page.getByRole("status")).toHaveText(/^This page has expired\./);
  });
}
