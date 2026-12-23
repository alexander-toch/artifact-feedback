import type { Page } from "@playwright/test";
import {
  artifact,
  chooseFromMenu,
  comment,
  expect,
  expectPinOn,
  feedback,
  formText,
  open,
  publish,
  region,
  send,
  test,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

type Reach = { left?: number; top?: number; right?: number; bottom?: number };

async function sizeOf(page: Page, name: string) {
  const box = await region(page, name).boundingBox();
  if (!box) throw new Error(`${name} is not visible`);
  return box;
}

// Where to draw around these regions, as far past them as told. A negative number stays inside.
async function around(page: Page, names: string[], { left = 0, top = 0, right = 0, bottom = 0 }: Reach) {
  await chooseFromMenu(page, "Create new annotation");
  await expect(artifact(page).getByRole("application")).toBeVisible();
  const boxes = await Promise.all(names.map((name) => sizeOf(page, name)));
  const [x, y] = [Math.min(...boxes.map((box) => box.x)), Math.min(...boxes.map((box) => box.y))];
  const [endX, endY] = [
    Math.max(...boxes.map((box) => box.x + box.width)),
    Math.max(...boxes.map((box) => box.y + box.height)),
  ];
  return { from: [x - left, y - top] as const, to: [endX + right, endY + bottom] as const };
}

async function draw(page: Page, names: string[], reach: Reach, text: string) {
  const { from, to } = await around(page, names, reach);
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(...to, { steps: 5 });
  await page.mouse.up();
  await formText(page).fill(text);
  await send(page);
}

const allSides = (by: number) => ({ left: by, top: by, right: by, bottom: by });

test("a rectangle drawn loosely around a section belongs to it, also in a narrow window and the next version", async ({
  page,
}) => {
  const { slug, url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  await draw(page, ["Team"], allSides(2), "Two pixels");
  await draw(page, ["Start"], { left: 25, top: 15, right: -200, bottom: -40 }, "From outside");
  await draw(page, ["Steps"], allSides(20), "Twenty pixels");
  expect((await feedback(slug)).map(({ element }) => element.anchor)).toEqual(["team", "start", "steps"]);

  await publish(site(2), { slug });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 720 });
    await page.reload();
    await expectPinOn(page, "Two pixels", region(page, "Team"));
    await expectPinOn(page, "From outside", region(page, "Start"));
    await expectPinOn(page, "Twenty pixels", region(page, "Steps"));
  }
});

test("a rectangle that also covers something else keeps all of it", async ({ page }) => {
  const small = (name: string) =>
    `<div role="region" aria-label="${name}" data-feedback-anchor="${name.toLowerCase()}">${name}</div>`;
  const note = `<div role="region" aria-label="Note">A line without a key</div>`;
  const body = section("Chart") + note + section("Table") + small("One") + small("Two");
  // SitePing's hint covers the top of the page, more of it with wider fonts.
  const lower = "<style>main { padding-top: 80px !important }</style>";
  const { slug, url } = await publish(html("Several", body, lower));
  await open(page, url, { name: "Dana" });
  await draw(page, ["One", "Two"], allSides(3), "Two small ones");
  await draw(page, ["Chart", "Table"], allSides(3), "Two sections");
  await draw(page, ["Chart", "Note"], allSides(3), "With the note");
  await draw(page, ["Note"], allSides(3), "Only the note");
  expect((await feedback(slug)).map(({ element }) => element.anchor)).toEqual([null, null, null, null]);
});

test("a rectangle across the border of two sections belongs to neither", async ({ page }) => {
  const flush = `<style>section { margin: 0 !important }</style>`;
  const { slug, url } = await publish(html("Border", section("First") + section("Second"), flush));
  await open(page, url, { name: "Dana" });
  const { height } = await sizeOf(page, "First");
  await draw(page, ["First"], { left: -40, top: 18 - height, right: -200, bottom: 14 }, "On the border");
  expect(await feedback(slug)).toMatchObject([{ element: { anchor: null } }]);
});

test("the innermost section with a key gets the comment", async ({ page }) => {
  const inner = section("Limits");
  const outer = `<section aria-label="Details" data-feedback-anchor="details"><h2>Details</h2><p>Text</p>${inner}</section>`;
  const { slug, url } = await publish(html("Nested", outer));
  await open(page, url, { name: "Dana" });
  await draw(page, ["Limits"], allSides(8), "Around the inner one");
  await comment(page, region(page, "Details"), "In the outer one");
  expect((await feedback(slug)).map(({ element }) => element.anchor)).toEqual(["limits", "details"]);
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true });

  test("a rectangle drawn loosely belongs to its section", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright can only drag a finger in Chromium");
    const { slug, url } = await publish(site(1));
    await open(page, url, { name: "Dana" });
    const { from, to } = await around(page, ["Team"], allSides(12));
    const session = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", at?: readonly [number, number]) =>
      session.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [{ x: at[0], y: at[1] }] : [] });
    await touch("touchStart", from);
    await touch("touchMove", to);
    await touch("touchEnd");
    await formText(page).fill("By hand");
    await send(page);
    expect(await feedback(slug)).toMatchObject([{ element: { anchor: "team" } }]);
  });
});
