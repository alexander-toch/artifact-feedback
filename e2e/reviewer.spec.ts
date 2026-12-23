import type { Locator } from "@playwright/test";
import {
  artifact,
  artifactRoot,
  BRANDED,
  cards,
  comment,
  expect,
  expectPinOn,
  feedback,
  form,
  formText,
  giveName,
  launcher,
  mark,
  nameButton,
  nameDialog,
  open,
  openPanel,
  openThread,
  PASSWORD,
  pins,
  press,
  publish,
  region,
  replies,
  reply,
  replyText,
  SITEPING,
  send,
  settle,
  test,
  thread,
  threadIsReady,
  unlock,
  widget,
  widgetIsThere,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

// The review page opens no name dialog for this long after a cancelled one.
const QUIET = 1000;

test("password: wrong, right, then remembered", async ({ page, noise }) => {
  noise.allow(/401/);
  const { slug, url } = await publish(html("Prices", section("Old")), { server: BRANDED });
  await publish(html("Prices", section("New")), { slug, server: BRANDED });

  await page.goto(`${url}?v=1`);
  await expect(page.getByLabel("Password")).toBeFocused();
  await expect(page).not.toHaveTitle(/Prices/);
  await page.keyboard.type("nope");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("Wrong password");
  await expect(page.getByLabel("Password")).toBeFocused();
  await page.keyboard.type(PASSWORD);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${url}?v=1`);
  await expect(region(page, "Old")).toBeVisible();
  await widgetIsThere(page);

  const other = await publish(html("Dates", section("Dates")), { server: BRANDED });
  await page.goto(other.url);
  await expect(region(page, "Dates")).toBeVisible();
});

test("behind the password, comments work, in the brand color made dark enough for white text", async ({
  page,
}) => {
  const { slug, url } = await publish(site(1), { server: BRANDED });
  await unlock(page, url);
  await mark(page, region(page, "Team"));
  await giveName(page, "Dana");
  await formText(page).fill("Too expensive?");
  const button = form(page).getByRole("button", { name: "Send" });
  await expect(button).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(button).toHaveCSS("background-color", "rgb(128, 115, 0)");
  await send(page);
  await expectPinOn(page, "Too expensive", region(page, "Team"));
  await openPanel(page);
  await openThread(page, "Too expensive");
  await reply(page, "And per person?");
  expect(await feedback(slug, BRANDED)).toMatchObject([
    { author: "Dana", message: "Too expensive?", replies: [{ author: "Dana", message: "And per person?" }] },
  ]);
});

test("a comment can be written with the keyboard alone", async ({ page, browserName }) => {
  const { slug, url } = await publish(html("Shop", `${section("Bag")}<button>Order</button>`));
  await open(page, url);
  const tabTo = async (target: Locator) => {
    const tab = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
    await expect(async () => {
      await page.keyboard.press(tab);
      await expect(target).toBeFocused({ timeout: 500 });
    }).toPass({ intervals: [0] });
  };
  await tabTo(artifact(page).getByRole("button", { name: "Order" }));
  await tabTo(launcher(page));
  await page.keyboard.press("Enter");
  await tabTo(artifact(page).getByRole("menuitem", { name: "Create new annotation" }));
  await page.keyboard.press("Enter");
  await expect(artifact(page).getByRole("application")).toBeFocused();
  await page.keyboard.press("Enter");
  // It opens as soon as the text field has the focus.
  await tabTo(nameDialog(page).getByRole("textbox"));
  await page.keyboard.type("Dana");
  await page.keyboard.press("Enter");
  await expect(formText(page)).toBeFocused();
  await page.keyboard.type("Say what happens next");
  await tabTo(form(page).getByRole("button", { name: "Send" }));
  await page.keyboard.press("Enter");
  await expectPinOn(page, "Say what", artifact(page).getByRole("button", { name: "Order" }));
  expect(await feedback(slug)).toMatchObject([
    { author: "Dana", message: "Say what happens next", element: { text: "Order" } },
  ]);
});

test("a cancelled name is not asked for again in the same form, and the comment comes from a guest", async ({
  page,
}) => {
  const { slug, url } = await publish(site(1));
  await page.clock.install();
  await open(page, url);
  await mark(page, region(page, "Team"));
  await expect(nameDialog(page).getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(formText(page)).toBeFocused();
  await page.keyboard.type("From nobody");
  await form(page).getByRole("button", { name: "Bug" }).click();
  await formText(page).click();
  await settle(page);
  await expect(nameDialog(page)).toBeHidden();
  await send(page);

  await page.clock.runFor(QUIET);
  await mark(page, region(page, "Start"));
  await nameDialog(page).getByRole("textbox").fill("   ");
  await page.keyboard.press("Enter");
  await expect(nameDialog(page)).toBeVisible();
  await giveName(page, "  Kim ");
  await expect(formText(page)).toBeFocused();
  await page.keyboard.type("From Kim");
  await send(page);
  expect(await feedback(slug)).toMatchObject([
    { author: "Guest", message: "From nobody", type: "bug" },
    { author: "Kim", message: "From Kim" },
  ]);
  await expect(widget(page).locator(SITEPING.namePrompt)).toHaveCount(0);
});

test("a reply asks for the name in the same way", async ({ page }) => {
  const { slug, url } = await publish(site(1));
  await page.clock.install();
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Team"), "Too expensive?");
  await page.evaluate(() => localStorage.clear());
  await page.addInitScript(() => window === top && localStorage.clear());

  await open(page, url);
  const answer = async (text: string, name?: string) => {
    await replyText(page).click();
    if (name) await giveName(page, name);
    else await nameDialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(replyText(page)).toBeFocused();
    await expect(replyText(page)).toHaveAttribute("maxlength", "2000");
    await page.keyboard.type(text);
    await thread(page).getByRole("button", { name: "Send" }).click();
    await expect(replies(page).filter({ hasText: text })).toBeVisible();
  };
  await openPanel(page);
  await openThread(page, "Too expensive");
  await answer("As a guest");
  await thread(page).getByRole("button", { name: "Back" }).click();
  await page.clock.runFor(QUIET);
  await openThread(page, "Too expensive");
  await answer("With a name", "Lee");
  const [{ replies: stored }] = await feedback(slug);
  expect(stored.map(({ author }) => author)).toEqual(["Guest", "Lee"]);
});

test("the name can be changed with the keyboard and is used for the next comment", async ({
  page,
  browserName,
}) => {
  const { slug, url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  const tab = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";

  await page.keyboard.press(tab);
  await expect(nameButton(page)).toBeFocused();
  await expect(nameButton(page)).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(" W");
  await page.keyboard.press("Enter");
  await expect(nameButton(page)).toHaveAccessibleName("Dana W, Change name");
  await expect(nameButton(page)).toBeFocused();

  await comment(page, region(page, "Team"), "One");
  await nameButton(page).click();
  await page.keyboard.press("Escape");
  await expect(nameDialog(page)).toBeHidden();
  await page.reload();
  await expect(nameButton(page)).toHaveText("Dana W");
  await comment(page, region(page, "Start"), "Two");
  expect((await feedback(slug)).map(({ author }) => author)).toEqual(["Dana W", "Dana W"]);
});

test("the name works with storage blocked, also on the next page of the artifact", async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== top) return;
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
  });
  const { slug, url } = await publish(site(1));
  await open(page, url);
  await mark(page, region(page, "Team"));
  await giveName(page, "Kim");
  await formText(page).fill("One");
  await send(page);
  await artifact(page).getByRole("link", { name: "Dates" }).click();
  await comment(page, region(page, "Schedule"), "Two");
  expect((await feedback(slug)).map(({ author }) => author)).toEqual(["Kim", "Kim"]);
});

test("a name given or changed in another tab is used here too", async ({ page, context }) => {
  const { slug, url } = await publish(site(1));
  await open(page, url);
  const other = await context.newPage();
  await open(other, url);
  await mark(page, region(page, "Team"));
  await expect(nameDialog(page)).toBeVisible();

  await mark(other, region(other, "Team"));
  await giveName(other, "Dana");
  await expect(nameDialog(page)).toBeHidden();
  await expect(nameButton(page)).toHaveText("Dana");
  await formText(page).fill("One");
  await send(page);

  await nameButton(other).click();
  await giveName(other, "Dana W");
  await expect(nameButton(page)).toHaveText("Dana W");
  await comment(page, region(page, "Start"), "Two");
  expect((await feedback(slug)).map(({ author }) => author)).toEqual(["Dana", "Dana W"]);
});

test("nothing leaves the deployment for a self-contained artifact", async ({ page }) => {
  const failed: string[] = [];
  page.on("response", (response) => {
    if (response.status() >= 400) failed.push(response.url());
  });
  const { slug, url } = await publish("examples/demo");
  await open(page, url, { name: "Dana" });
  const express = artifact(page).getByText("Express");
  await express.click();
  await expect(artifact(page).getByRole("definition").last()).toHaveText("€143.90");
  await comment(page, artifact(page).getByRole("region", { name: "Delivery", exact: true }), "How fast?");
  await artifact(page).getByLabel("Phone").fill("0660 000000");
  await artifact(page).getByRole("button", { name: "Submit" }).click();
  await artifact(page).getByRole("link", { name: "Back to the shop" }).click();
  await expect(artifact(page).getByRole("heading", { name: "Your bag" })).toBeVisible();
  await expect(pins(page)).toHaveCount(0);
  expect(failed.filter((address) => !address.endsWith("/favicon.ico"))).toEqual([]);
  expect(await feedback(slug)).toMatchObject([
    { page: "/index.html#/checkout", element: { anchor: "delivery" } },
  ]);
});

test.describe("a German browser", () => {
  test.use({ locale: "de-DE" });

  test("gets a German page and widget", async ({ page }) => {
    const { slug, url } = await publish(site(1));
    await open(page, url);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await artifact(page).getByRole("button", { name: "Feedback-Menü" }).click();
    await artifact(page).getByRole("menuitem", { name: "Neue Anmerkung erstellen" }).click();
    const box = await region(page, "Team").boundingBox();
    await page.mouse.click((box?.x ?? 0) + 30, (box?.y ?? 0) + 20);
    const text = artifact(page).getByPlaceholder("Beschreibe dein Feedback...");
    await page.getByRole("dialog", { name: "Dein Name" }).getByRole("textbox").fill("Dana");
    await page.getByRole("button", { name: "Speichern" }).click();
    await text.fill("Zu teuer");
    await artifact(page).getByRole("button", { name: "Senden" }).click();
    await artifact(page)
      .getByRole("button", { name: /^Feedback-Menü, .*1/ })
      .click();
    await artifact(page).getByRole("menuitem", { name: "Seitenleiste anzeigen" }).click();
    const sidebar = artifact(page).getByRole("complementary", { name: "Feedback-Panel" });
    await expect(sidebar.getByRole("listitem", { name: /Offen — Zu teuer$/ })).toBeVisible();
    expect(await feedback(slug)).toMatchObject([{ author: "Dana" }]);
  });
});

test("no label names the comment library, in any language", async ({ page }) => {
  const { url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Team"), "One");
  for (const language of ["en", "fr", "de", "es", "it", "pt-BR", "ru", "ja", "ko"]) {
    await page.setExtraHTTPHeaders({ "Accept-Language": language });
    await page.reload();
    // The list opens the panel, which the widget creates only then.
    await widget(page).getByRole("button", { name: /1/ }).click();
    await artifact(page).getByRole("menuitem").first().click();
    await expect(artifact(page).getByRole("complementary").getByRole("listitem")).toBeVisible();
    const named = () =>
      widget(page).evaluate((host) => {
        const roots = [document, host.shadowRoot as ShadowRoot];
        const elements = roots.flatMap((root) => [...root.querySelectorAll("*")]);
        const names = ["aria-label", "title", "placeholder", "alt"];
        const labels = elements.flatMap((element) => names.map((name) => element.getAttribute(name) ?? ""));
        return labels.filter((label) => /siteping/i.test(label));
      });
    await expect.poll(named, language).toEqual([]);
  }
});

test.describe("on a phone", () => {
  test.use({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    // Firefox has no such mode.
    isMobile: async ({ browserName }, use) => use(browserName !== "firefox"),
  });

  test("works at 360 px width with touch", async ({ page }) => {
    const { slug, url } = await publish(site(1));
    await open(page, url);
    await mark(page, region(page, "Team"));
    await expect(form(page).getByRole("button", { name: "Question" })).toBeFocused();
    await expect(nameDialog(page)).toBeHidden();
    await formText(page).tap();
    await giveName(page, "Dana");
    await expect(formText(page)).toBeFocused();
    await page.keyboard.type("On the phone");
    await send(page);
    const width = () => artifactRoot(page).evaluate((root) => root.scrollWidth);
    await expect(pins(page)).toBeVisible();
    expect(await width()).toBeLessThanOrEqual(360);

    await pins(page).tap();
    await threadIsReady(page);
    await replyText(page).tap();
    await page.keyboard.type("Phone reply");
    await press(page, thread(page).getByRole("button", { name: "Send" }));
    await expect(replies(page)).toHaveText(/Phone reply/);
    expect(await width()).toBeLessThanOrEqual(360);
    expect(await feedback(slug)).toMatchObject([
      { message: "On the phone", replies: [{ author: "Dana", message: "Phone reply" }] },
    ]);
  });
});

test("the details of a comment show no browser, and Mine and Delete are left out", async ({ page }) => {
  const { url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Team"), "One");
  await openPanel(page);
  await expect(artifact(page).getByRole("button", { name: "Mine" })).toHaveCount(0);
  await expect(cards(page).getByRole("button", { name: "Delete" })).toHaveCount(0);
  await cards(page).getByRole("checkbox").click();
  const bulk = artifact(page).getByRole("toolbar", { name: "Bulk actions" });
  await expect(bulk.getByRole("button", { name: "Resolve 1" })).toBeVisible();
  await expect(bulk.getByRole("button", { name: /Delete/ })).toHaveCount(0);
  await bulk.getByRole("button", { name: "Deselect" }).click();

  await openThread(page, "One");
  await expect(thread(page)).toContainText(/Author.*Created.*Viewport/s);
  await expect(thread(page)).not.toContainText(/Browser|Unknown/);
  await expect(thread(page).getByRole("button", { name: "Delete" })).toHaveCount(0);
});
