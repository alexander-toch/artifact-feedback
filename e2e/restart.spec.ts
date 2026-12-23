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

// One after the other, because they share a server and one of them stops it.
test.describe.configure({ mode: "default" });

test("publishes a folder of 500 files, although only the data folder is writable", async () => {
  const files = Array.from({ length: 499 }, (_, i) => [`${i}.txt`, String(i)]);
  expect(await publish({ "index.html": "<p>x</p>", ...Object.fromEntries(files) })).toMatchObject({
    version: 1,
  });
});

test("comments survive docker compose restart", async ({ page }) => {
  const { slug, url } = await publish("examples/demo");
  const delivery = artifact(page).getByRole("region", { name: "Delivery", exact: true });
  await open(page, url, { name: "Dana" });
  await comment(page, delivery, "How fast is express?");
  await openPanel(page);
  await openThread(page, "How fast");
  await reply(page, "Next day would be good");
  const before = await feedback(slug);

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

test("a second instance on the same data refuses to start", async () => {
  const second = () => compose("run", "--rm", "--no-deps", "plain");
  expect(second).toThrow(/Another instance is using \/data\. Stop it first/);
  expect((await fetch(`${PLAIN}/healthz`)).status).toBe(200);
});
