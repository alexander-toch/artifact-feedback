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
  nextPoll,
  open,
  openPanel,
  openThread,
  panel,
  passTime,
  pins,
  publish,
  replies,
  reply,
  test,
  thread,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

const versionList = (page: Page) => page.getByRole("combobox", { name: "Version" });
// The label drawn over the native list.
const versionLabel = (page: Page) => page.locator(".versions .long");

async function expectVersion(page: Page, version: number) {
  await expect(versionList(page)).toHaveValue(String(version));
  await expect(versionLabel(page)).toHaveText(`Version ${version}`);
  await expect(artifact(page).getByRole("region", { name: `Text ${version}` })).toBeVisible();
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
  await comment(page, artifact(page).getByRole("region", { name: "Team" }), "Too expensive?");
  await openPanel(page);
  await openThread(page, "Too expensive");
  await reply(page, "And per person?");
  await publish(site(2), { slug });

  await page.goto(`${url}?v=1`);
  await expect(page.getByText("Older version, read-only")).toBeVisible();
  await expect(pins(page)).toHaveAccessibleName(/Open — Too expensive\?$/);
  await artifact(page)
    .getByRole("button", { name: /^Feedback menu/ })
    .click();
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
  noise.allow(/latest|fail|blocked|connect/i);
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
  await expect(artifact(page).getByRole("region", { name: "News" })).toBeVisible();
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
  });
}
