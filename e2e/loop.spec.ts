import {
  artifact,
  artifactRoot,
  comment,
  expect,
  expectPinOn,
  feedback,
  form,
  formText,
  giveName,
  LATEST,
  launcher,
  mark,
  nameDialog,
  nextPoll,
  open,
  openPanel,
  openThread,
  pins,
  publish,
  region,
  replies,
  reply,
  SITEPING,
  send,
  setStatus,
  settle,
  teamReply,
  test,
  thread,
  widget,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

test("publish, comment, fix, carried over, reply, resolve", async ({ page }) => {
  const { slug, url } = await publish(site(1));
  const team = region(page, "Team");

  await open(page, url);
  await expect(nameDialog(page)).toBeHidden();
  await mark(page, team);
  await giveName(page, "Dana");
  await expect(formText(page)).toBeFocused();
  await expect(formText(page)).toHaveAttribute("maxlength", "2000");
  await page.keyboard.type("Too expensive?");
  await form(page).getByRole("button", { name: "Change" }).click();
  await expect(artifact(page).getByLabel(/e-?mail/i)).toHaveCount(0);
  await expect(widget(page).locator(SITEPING.namePrompt)).toHaveCount(0);
  await send(page);

  const [stored] = await feedback(slug);
  expect(stored).toMatchObject({
    author: "Dana",
    message: "Too expensive?",
    type: "change",
    page: "/index.html",
    version: 1,
    status: "open",
    element: { anchor: "team" },
  });

  await publish(site(2), { slug });
  await teamReply(stored.id, "It is €14 now.");
  await setStatus(stored.id, "resolved");

  await page.reload();
  await expect(pins(page)).toHaveAccessibleName(/Resolved — \[v1\] Too expensive\?$/);
  await expectPinOn(page, "Too expensive", team);

  await openPanel(page);
  await openThread(page, "Too expensive");
  await expect(replies(page)).toHaveText(/^Alex\s*Team.*It is €14 now\.$/);
  await thread(page).getByRole("button", { name: "Reopen" }).click();
  await expect.poll(async () => (await feedback(slug))[0].status).toBe("open");

  await openThread(page, "Too expensive");
  await reply(page, "Then it is fine");
  await expect(widget(page).locator(SITEPING.namePrompt)).toHaveCount(0);
  await thread(page).getByRole("button", { name: "Resolve" }).click();
  await expect.poll(async () => (await feedback(slug))[0].status).toBe("resolved");
  expect((await feedback(slug))[0].replies).toMatchObject([
    { author: "Alex", team: true },
    { author: "Dana", team: false, message: "Then it is fine" },
  ]);
});

test("the name and pins keep working on a second page of the same artifact", async ({ page }) => {
  const { slug, url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Start"), "On the first page");
  await expect(pins(page)).toHaveCount(1);

  await artifact(page).getByRole("link", { name: "Dates" }).click();
  const schedule = region(page, "Schedule");
  await comment(page, schedule, "Which January?");
  await expect(pins(page)).toHaveAccessibleName(/Which January\?$/);
  expect(await feedback(slug)).toMatchObject([
    { page: "/index.html", author: "Dana" },
    { page: "/dates.html", author: "Dana" },
  ]);

  await artifact(page).getByRole("link", { name: "Plans" }).click();
  await expect(pins(page)).toHaveAccessibleName(/On the first page$/);
});

test("comments on #/a do not show on #/b", async ({ page }) => {
  const views = JSON.stringify({ "#/a": section("Basket"), "#/b": section("Checkout") });
  const router = `<script>
    const show = () => { view.innerHTML = ${views}[location.hash] ?? "" };
    addEventListener("hashchange", show);
  </script>`;
  const links = `<nav><a href="#/a">Basket</a> <a href="#/b">Checkout</a></nav>`;
  const { slug, url } = await publish(html("Shop", `${links}<div id="view"></div>${router}`));
  const link = (name: string) => artifact(page).getByRole("link", { name });

  await open(page, url, { name: "Dana" });
  await link("Basket").click();
  await comment(page, region(page, "Basket"), "On a");
  await expect(pins(page)).toHaveAccessibleName(/On a$/);
  await link("Checkout").click();
  await expect(pins(page)).toHaveCount(0);
  await comment(page, region(page, "Checkout"), "On b");
  await expect(pins(page)).toHaveAccessibleName(/On b$/);
  await link("Basket").click();
  await expect(pins(page)).toHaveAccessibleName(/On a$/);
  expect((await feedback(slug)).map((item) => item.page)).toEqual(["/index.html#/a", "/index.html#/b"]);
});

for (const [how, write] of [
  ["adds it", "document.querySelector('main').insertAdjacentHTML('beforeend', content)"],
  ["writes its whole body anew", "document.body.innerHTML = content"],
]) {
  test(`pins attach when the artifact renders with JavaScript after load and ${how}`, async ({ page }) => {
    const code = `const content = ${JSON.stringify(section("Late"))}; const render = () => { ${write} }`;
    const { slug, url } = await publish(html("Late", "Loading", `<script>${code}</script>`));
    const render = () => artifactRoot(page).evaluate("render()");

    await page.clock.install();
    await open(page, url, { name: "Dana" });
    await render();
    await comment(page, region(page, "Late"), "Late one");
    expect(await feedback(slug)).toHaveLength(1);

    await page.reload();
    // SitePing has the comment, but has looked for its place in vain. It would not look again by itself.
    await expect(launcher(page)).toHaveAccessibleName(/1$/);
    await settle(page);
    await expect(pins(page)).toHaveCount(0);
    await render();
    await page.clock.runFor(5000);
    await expectPinOn(page, "Late one", region(page, "Late"));
  });
}

test("a page left open during a publish can still submit; it is stored as v1", async ({ page }) => {
  const { slug, url } = await publish(site(1));
  await page.clock.install();
  await open(page, url, { name: "Dana" });
  await publish(site(2), { slug });
  await nextPoll(page, LATEST);
  await expect(page.getByRole("status")).toHaveText("New version available");
  await comment(page, region(page, "Team"), "Seen in the old one");
  expect(await feedback(slug)).toMatchObject([{ version: 1, message: "Seen in the old one" }]);
});
