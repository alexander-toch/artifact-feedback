import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import {
  artifact,
  BRANDED,
  comment,
  expect,
  LATEST,
  mark,
  nameButton,
  nameDialog,
  nextPoll,
  open,
  openPanel,
  openThread,
  publish,
  test,
  unlock,
} from "./helpers.ts";
import { html, section } from "./pages.ts";

const serious = async (axe: AxeBuilder) => {
  const { violations } = await axe.analyze();
  return violations.filter(({ impact }) => impact === "serious" || impact === "critical");
};
const ofPage = (page: Page) => serious(new AxeBuilder({ page }).exclude("iframe"));

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`in ${colorScheme} mode`, () => {
    test.use({ colorScheme });

    test("the review, password and not-found pages have no serious axe violations", async ({
      page,
      noise,
    }) => {
      noise.allow(/40[14]/);
      await page.clock.install();
      const { slug, url } = await publish(html("Prices", section("Old")), { server: BRANDED });
      await publish(html("Prices", section("New")), { slug, server: BRANDED });

      await page.goto(url);
      expect(await ofPage(page), "password page").toEqual([]);
      await page.getByLabel("Password").fill("nope");
      await page.getByRole("button", { name: "Open" }).click();
      await expect(page.getByRole("alert")).toBeVisible();
      expect(await ofPage(page), "password page with an error").toEqual([]);
      await page.goto(`${BRANDED}/a/unknown`);
      expect(await ofPage(page), "not-found page").toEqual([]);

      await unlock(page, url);
      await open(page, `${url}?v=1`, { name: "Dana" });
      await page.route(LATEST, (route) => route.fulfill({ json: { version: 3 } }));
      await nextPoll(page, LATEST);
      await expect(page.getByRole("button", { name: "Load" })).toBeVisible();
      expect(await ofPage(page), "review page with everything in the bar").toEqual([]);
      await nameButton(page).click();
      await expect(nameDialog(page)).toBeVisible();
      expect(await ofPage(page), "name dialog").toEqual([]);
    });
  });
}

test("axe violations of the comment widget are reported, not failed on", async ({ page }, {
  annotations,
}) => {
  const report = async (state: string) => {
    for (const { id, nodes } of await serious(new AxeBuilder({ page }).include(["iframe", "body"]))) {
      const description = nodes.map(({ target }) => target.join(" ")).join(", ");
      annotations.push({ type: `${state}: ${id}`, description });
      console.log(`SitePing, ${state}: ${id} on ${nodes.length} elements`);
    }
  };
  const { url } = await publish(html("Text", section("Text")));
  await open(page, url, { name: "Dana" });
  await comment(page, artifact(page).getByRole("region", { name: "Text" }), "One");
  await openPanel(page);
  await report("comment list");
  await openThread(page, "One");
  await report("thread");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await mark(page, artifact(page).getByRole("region", { name: "Text" }));
  await report("form");
});
