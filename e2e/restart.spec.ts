import {
  artifact,
  comment,
  expect,
  expectPinOn,
  feedback,
  open,
  openPanel,
  openThread,
  PLAIN,
  publish,
  replies,
  reply,
  test,
} from "./helpers.ts";
import { compose } from "./servers.ts";

test("comments survive docker compose restart", async ({ page }) => {
  const { slug, url } = await publish("examples/demo");
  const delivery = artifact(page).getByRole("region", { name: "Delivery", exact: true });
  await open(page, url, { name: "Dana" });
  await comment(page, delivery, "How fast is express?");
  await openPanel(page);
  await openThread(page, "How fast");
  await reply(page, "Next day would be good");
  const before = await feedback(slug);
  await page.goto("about:blank");

  compose("restart", "plain");
  await expect
    .poll(() =>
      fetch(`${PLAIN}/healthz`).then(
        ({ status }) => status,
        () => 0,
      ),
    )
    .toBe(200);
  expect(await feedback(slug)).toEqual(before);
  await open(page, url);
  await expectPinOn(page, "How fast", delivery);
  await openPanel(page);
  await openThread(page, "How fast");
  await expect(replies(page)).toHaveText(/Next day would be good$/);
});
