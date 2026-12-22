import type { Page } from "@playwright/test";
import {
  artifact,
  BRANDED,
  expect,
  LATEST,
  nextPoll,
  open,
  PLAIN,
  publish,
  test,
  unlock,
} from "./helpers.ts";
import { html, section } from "./pages.ts";

const WIDTHS = [320, 360, 719, 720, 768, 900, 1280];
const LONG_BRAND = "Norda Consulting and Partners International Holding";
const TITLE = "Onboarding, findings of the second quarter and a proposal for the steering group";

const tooWide = (page: Page) =>
  page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth);

async function atEveryWidth(
  page: Page,
  what: string,
  check: (width: number, where: string) => Promise<void>,
) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 740 });
    const where = `${what} at ${width} px`;
    expect.soft(await tooWide(page), `${where}: too wide by`).toBeLessThanOrEqual(0);
    await check(width, where);
  }
}

async function checkBar(page: Page, what: string, notes: boolean) {
  await atEveryWidth(page, what, async (width, where) => {
    const bar = page.getByRole("banner");
    const title = await bar.getByRole("heading").boundingBox();
    if (width >= 720) expect.soft(title?.width, `${where}: width of the title`).toBeGreaterThan(157);
    expect.soft(title?.y, `${where}: the title is in the first row`).toBeLessThan(10);
    if (!notes)
      expect.soft((await bar.boundingBox())?.height, `${where}: height of the bar`).toBeLessThan(50);

    // The tab key follows the order in the document.
    const boxes = await bar
      .locator("select, button:visible")
      .evaluateAll((all) => all.map((one) => one.getBoundingClientRect().toJSON() as DOMRect));
    const inOrder = boxes.every(({ left, top }, i) => {
      const before = boxes[i - 1];
      return !before || top > before.bottom - 8 || left > before.left;
    });
    expect.soft(inOrder, `${where}: controls are in the order of the tab key`).toBe(true);
  });
}

for (const [server, brands] of [
  [PLAIN, [""]],
  [BRANDED, ["Norda Consulting", LONG_BRAND, `${LONG_BRAND}, without a logo`]],
] as const) {
  test(`the bar fits at every width ${server === PLAIN ? "without" : "with"} a brand`, async ({ page }) => {
    test.slow();
    const { slug, url } = await publish(html(TITLE, section("One")), { server });
    await publish(html(TITLE, section("Two")), { slug, server });
    await page.clock.install();
    await page.route(LATEST, (route) => route.fulfill({ json: { version: 3 } }));
    if (server === BRANDED) await unlock(page, url);

    for (const language of ["en", "de", "ru", "ja"]) {
      await page.setExtraHTTPHeaders({ "Accept-Language": language });
      for (const notes of [false, true]) {
        await open(page, notes ? `${url}?v=1` : url, { name: "Maximiliane Oberhofer-Lindqvist" });
        if (notes) await nextPoll(page, LATEST);
        if (notes) await expect(page.getByRole("status")).not.toBeEmpty();
        for (const brand of brands) {
          await page.evaluate((text) => {
            const [name, logoIsGone] = text.split(", ");
            const mark = document.querySelector(".brand span");
            if (mark) mark.textContent = name;
            if (logoIsGone) document.querySelector(".brand img")?.remove();
          }, brand);
          await checkBar(page, `${language}, ${notes ? "both notes" : "no notes"}, brand "${brand}"`, notes);
        }
      }
    }
  });
}

test("the password page and the not-found page fit, and show the whole brand name", async ({
  page,
  noise,
}) => {
  noise.allow(/404/);
  const { url } = await publish(html("Private", section("Text")), { server: BRANDED });
  for (const address of [url, `${BRANDED}/a/unknown`]) {
    await page.goto(address);
    const brand = page.getByText("Norda Consulting");
    await atEveryWidth(page, address, async (_, where) => {
      const cut = await brand.evaluate((name) => name.scrollWidth - name.clientWidth);
      expect.soft(cut, `${where}: brand name cut by`).toBeLessThanOrEqual(0);
    });
    await brand.evaluate((name, text) => {
      name.textContent = text;
    }, LONG_BRAND);
    await atEveryWidth(page, `${address} with a long brand name`, async () => {});
  }
});

test.describe("in dark mode", () => {
  test.use({ colorScheme: "dark" });

  test("an artifact without a background stays on white", async ({ page, noise }) => {
    // From the screenshot, in WebKit.
    noise.allow(/Refused to apply a stylesheet/);
    const { url } = await publish("<!doctype html><title>Bare</title><p>Bare</p>");
    await open(page, url);
    await expect(artifact(page).getByText("Bare")).toBeVisible();
    const shot = await page.screenshot({ clip: { x: 600, y: 400, width: 4, height: 4 } });
    const blank = await page.context().newPage();
    const color = await blank.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas").getContext("2d");
      canvas?.drawImage(image, 0, 0);
      return [...(canvas?.getImageData(1, 1, 1, 1).data ?? [])];
    }, shot.toString("base64"));
    expect(color).toEqual([255, 255, 255, 255]);
  });
});
