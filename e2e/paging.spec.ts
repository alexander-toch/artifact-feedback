import type { Page } from "@playwright/test";
import {
  artifact,
  cards,
  comment,
  copyComment,
  expect,
  LIST,
  nextPoll,
  open,
  openPanel,
  panel,
  pins,
  publish,
  test,
} from "./helpers.ts";
import { site } from "./pages.ts";

const region = (page: Page, name: string) => artifact(page).getByRole("region", { name });
const numbered = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const numbersOf = (labels: (string | null)[]) =>
  labels.map((label) => Number(/#(\d+)/.exec(label ?? "")?.[1]));

for (const count of [100, 101, 230]) {
  test(`a page with ${count} comments shows each once, 100 at a time`, async ({ page }) => {
    const { slug, url } = await publish(site(1));
    await page.clock.install();
    await open(page, url, { name: "Dana" });
    await comment(page, region(page, "Team"), "Copy 0");
    copyComment(slug, count - 1);
    await artifact(page).getByRole("link", { name: "Dates" }).click();
    await comment(page, region(page, "Schedule"), "On the other page");

    // Pins in one place are drawn as one button, so all of them are counted, not only the visible ones.
    const allPins = artifact(page).locator('[aria-label^="Feedback #"]:not(siteping-widget *)');
    const labels = async (of: typeof allPins) => of.evaluateAll((all) => all.map((one) => one.ariaLabel));
    await page.reload();
    await expect(allPins).toHaveCount(100);
    expect(numbersOf(await labels(allPins))).toEqual(numbered(100));
    await openPanel(page);
    const more = panel(page).getByRole("button", { name: /^Load more/ });
    for (let shown = 100; shown < count; shown += 100) {
      await expect(cards(page)).toHaveCount(shown);
      await expect(more).toHaveText(`Load more (${count - shown} remaining)`);
      await more.click();
    }
    await expect(cards(page)).toHaveCount(count);
    await expect(more).toHaveCount(0);
    const texts = await labels(cards(page));
    expect(numbersOf(texts)).toEqual(numbered(count));
    expect(texts.map((text) => Number(/Copy (\d+)$/.exec(text ?? "")?.[1]))).toEqual(
      numbered(count).map((number) => count - number),
    );
    await expect(allPins).toHaveCount(count);
    await expect(panel(page)).toContainText(new RegExp(`${count}\\s*Open`));

    await panel(page).getByRole("radio", { name: "All pages" }).click();
    await expect(more).toHaveText(`Load more (${count + 1 - 100} remaining)`);
    await expect(cards(page).first()).toHaveAccessibleName(/On the other page$/);
    await page.keyboard.press("Escape");
    await expect(panel(page)).toHaveCount(0);
    await comment(page, region(page, "Start"), "Newest");
    await nextPoll(page, LIST);
    await expect(pins(page, "Newest")).toHaveAccessibleName(/^Feedback #1:/);
  });
}

test("a page without comments says so", async ({ page }) => {
  const { url } = await publish(site(1));
  await open(page, url);
  await expect(artifact(page).getByRole("button", { name: /^Feedback menu/ })).toHaveAccessibleName(
    "Feedback menu",
  );
  await openPanel(page);
  await expect(panel(page)).toContainText("No feedback yet");
  await expect(pins(page)).toHaveCount(0);
});
