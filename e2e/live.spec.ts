import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import {
  api,
  artifact,
  artifactRoot,
  cards,
  comment,
  countRequests,
  expect,
  expectPinOn,
  feedback,
  form,
  formText,
  LATEST,
  LIST,
  mark,
  nextPoll,
  open,
  openPanel,
  openThread,
  PLAIN,
  type Published,
  passTime,
  pins,
  press,
  publish,
  region,
  replies,
  replyText,
  setStatus,
  settle,
  teamReply,
  test,
  thread,
  widget,
} from "./helpers.ts";
import { html, section, site } from "./pages.ts";

// A page with a clock and one comment, "One".
async function withComment(page: Page, content: Parameters<typeof publish>[0] = site(1)) {
  const published = await publish(content);
  await page.clock.install();
  await open(page, published.url, { name: "Dana" });
  await comment(page, region(page, "Start"), "One");
  await expect(pins(page)).toHaveCount(1);
  const [{ id }] = await feedback(published.slug);
  return { ...published, id };
}

// Cancel in the form goes back to drawing, during which nothing is refreshed either.
async function stopCommenting(page: Page) {
  await page.keyboard.press("Escape");
  await expect(artifact(page).getByRole("application")).toBeHidden();
}

const hide = (page: Page, hidden: boolean) =>
  artifactRoot(page).evaluate((_, value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

test("a status and a reply from the team arrive without a reload", async ({ page }) => {
  const { id } = await withComment(page);
  await setStatus(id, "resolved");
  await nextPoll(page, LIST);
  await expect(pins(page)).toHaveAccessibleName(/, Resolved — One$/);

  await openPanel(page);
  await openThread(page, "One");
  await teamReply(id, "First answer");
  await nextPoll(page, LIST);
  await expect(replies(page)).toHaveText(/First answer/);
});

test("a comment by another reviewer arrives without a reload", async ({ page, browser }) => {
  const { url } = await withComment(page);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await open(other, url, { name: "Robin" });
    await expect(pins(other)).toHaveAccessibleName(/One$/);
    await comment(other, region(other, "Team"), "From Robin");
  } finally {
    await context.close();
  }
  await expect(pins(page)).toHaveCount(1);
  await nextPoll(page, LIST);
  await expect(pins(page)).toHaveCount(2);
  await expectPinOn(page, "From Robin", region(page, "Team"));
  await openPanel(page);
  await openThread(page, "From Robin");
  await expect(thread(page)).toContainText("Robin");
});

test("a refresh leaves the text and the focus of the reviewer alone", async ({ page }) => {
  const { id } = await withComment(page);
  await openPanel(page);
  await openThread(page, "One");

  await replyText(page).click();
  await teamReply(id, "First answer");
  await nextPoll(page, LIST);
  await expect(replies(page)).toHaveCount(1);
  await expect(replyText(page)).toBeFocused();
  await page.keyboard.type("Half a reply");

  const polls = countRequests(page, LIST);
  await teamReply(id, "Second answer");
  await passTime(page, 130);
  expect(polls.count).toBe(0);
  await expect(replyText(page)).toHaveValue("Half a reply");

  const link = artifact(page).getByRole("link", { name: "Plans" });
  await link.focus();
  await nextPoll(page, LIST);
  await expect(replies(page)).toHaveCount(2);
  await expect(replyText(page)).toHaveValue("Half a reply");
  await expect(link).toBeFocused();

  // The drawing removes this button, so the focus goes to the first one in the thread.
  await replyText(page).fill("");
  await thread(page).getByRole("button", { name: "Go to annotation" }).focus();
  await teamReply(id, "Third answer");
  await nextPoll(page, LIST);
  await expect(replies(page)).toHaveCount(3);
  await expect(thread(page).getByRole("button", { name: "Back" })).toBeFocused();

  await thread(page).getByRole("button", { name: "Back" }).click();
  await cards(page).focus();
  await setStatus(id, "resolved");
  await nextPoll(page, LIST);
  await expect(cards(page)).toHaveAccessibleName(/Resolved/);
  await expect(cards(page)).toBeFocused();
});

test("an open form and a hidden tab stop the refresh, and coming back starts it", async ({ page }) => {
  const { id } = await withComment(page);
  await mark(page, region(page, "Team"));
  await formText(page).fill("Draft");
  await setStatus(id, "resolved");
  const polls = countRequests(page, LIST);
  await passTime(page, 130);
  expect(polls.count).toBe(0);
  await expect(formText(page)).toHaveValue("Draft");
  await stopCommenting(page);

  await hide(page, true);
  await passTime(page, 130);
  expect(polls.count).toBe(0);
  await hide(page, false);
  await expect(pins(page)).toHaveAccessibleName(/Resolved — One$/);
});

test("an unchanged list is answered with 304, and nothing is drawn again", async ({ page }) => {
  const { id } = await withComment(page);
  // Read in the page, because Playwright reports a 304 as 200 in WebKit.
  await artifactRoot(page).evaluate(() => {
    const statuses: number[] = [];
    Object.assign(window, { statuses });
    const { send } = XMLHttpRequest.prototype;
    XMLHttpRequest.prototype.send = function (body) {
      this.addEventListener("load", () => statuses.push(this.status));
      send.call(this, body);
    };
  });
  const statuses = () => artifactRoot(page).evaluate("statuses.splice(0)") as Promise<number[]>;
  const poll = async () => {
    await nextPoll(page, LIST);
    await expect.poll(() => artifactRoot(page).evaluate("statuses.length")).toBeGreaterThan(0);
    await settle(page);
    return statuses();
  };

  // The comment just sent is new for the list that was loaded before it.
  await poll();
  await pins(page).evaluate((pin) => pin.setAttribute("data-drawn", "once"));
  const drawn = () => pins(page).getAttribute("data-drawn");
  expect(new Set([...(await poll()), ...(await poll())])).toEqual(new Set([304]));
  expect(await drawn()).toBe("once");

  await setStatus(id, "resolved");
  expect((await poll())[0]).toBe(200);
  await expect(pins(page)).toHaveAccessibleName(/Resolved/);
  await statuses();
  expect(new Set(await poll())).toEqual(new Set([304]));
});

test("the artifact sees no click when a refresh draws the open thread again", async ({ page }) => {
  const listener = `<script>
    const heard = [];
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"])
      for (const target of [window, document]) target.addEventListener(type, () => heard.push(type), true);
  </script>`;
  const { id } = await withComment(page, html("Clicks", section("Start"), listener));
  await openPanel(page);
  await openThread(page, "One");
  const heard = () => artifactRoot(page).evaluate("heard.length");
  const before = await heard();
  expect(before).toBeGreaterThan(0);
  await teamReply(id, "Answer");
  await nextPoll(page, LIST);
  await expect(replies(page)).toHaveText(/Answer/);
  expect(await heard()).toBe(before);
});

test("a replaced link: the text stays, one notice, no more requests, and not found after a reload", async ({
  page,
  noise,
}) => {
  noise.allow(/40[14]/);
  const { slug, url }: Published = await publish(site(1));
  await page.clock.install();
  await open(page, url, { name: "Dana" });
  const status = page.getByRole("status");
  await expect(status).toBeEmpty();
  await status.evaluate((element) => {
    const said: string[] = [];
    Object.assign(window, { said });
    new MutationObserver(() => said.push(element.textContent)).observe(element, { childList: true });
  });

  await mark(page, region(page, "Team"));
  await formText(page).fill("Typed before the night");
  await api("POST", `/artifacts/${slug}/link`);
  for (let i = 0; i < 2; i++) {
    const refused = page.waitForResponse((response) => response.status() === 401);
    await press(page, form(page).getByRole("button", { name: "Send" }));
    await refused;
    await expect(form(page).getByRole("button", { name: "Send" })).toBeEnabled();
  }
  await expect(status).toHaveText("This page has expired. Copy any unsent text before you reload it.");
  await expect(formText(page)).toHaveValue("Typed before the night");
  await expect(formText(page)).toBeEditable();

  await stopCommenting(page);
  const requests = countRequests(page, new RegExp(`${LIST.source}|${LATEST.source}`));
  await passTime(page, 190);
  expect(requests.count).toBe(0);
  expect(await page.evaluate("said.length")).toBe(1);

  await page.getByRole("button", { name: "Reload" }).click();
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

test.describe("in German on a phone", () => {
  test.use({ locale: "de-DE", viewport: { width: 360, height: 740 } });

  test("a grant that ran out is noticed by a refresh, and a reload opens the same version", async ({
    page,
    noise,
  }) => {
    noise.allow(/401/);
    const { slug, url } = await publish(site(1));
    await publish(site(2), { slug });
    await page.clock.install();
    await open(page, `${url}?v=1`);
    await page.route(LIST, (route) =>
      route.continue({ headers: { ...route.request().headers(), "x-artifact-grant": "ran.out" } }),
    );
    await nextPoll(page, LIST);
    await expect(page.getByRole("status")).toHaveText(/^Diese Seite ist abgelaufen\./);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

    await page.unroute(LIST);
    await page.getByRole("button", { name: "Neu laden" }).click();
    await expect(page.getByRole("status")).toBeEmpty();
    await expect(widget(page)).toBeAttached();
    expect(page.url()).toBe(`${url}?v=1`);
  });
});

test("a list that takes longer than SitePing's limit still arrives, with one request", async ({
  page,
  noise,
}) => {
  noise.allow(/^other host: http:\/\/localhost/);
  const { slug, url } = await publish(site(1));
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Start"), "One");

  let finish = () => {};
  let lists = 0;
  const slow = createServer((incoming, outgoing) => {
    const { method, headers } = incoming;
    const onward = httpRequest(`${PLAIN}${incoming.url}`, { method, headers }, async (answer) => {
      outgoing.writeHead(answer.statusCode ?? 500, answer.headers);
      if (!LIST.test(incoming.url ?? "") || method !== "GET") return answer.pipe(outgoing);
      lists++;
      const body = Buffer.concat(await answer.toArray());
      outgoing.write(body.subarray(0, 100));
      finish = () => outgoing.end(body.subarray(100));
    });
    incoming.pipe(onward);
  }).listen(0, "localhost");
  try {
    await expect.poll(() => slow.listening).toBe(true);
    const address = `http://localhost:${(slow.address() as AddressInfo).port}`;
    await page.clock.install();
    await open(page, `${address}/a/${slug}`);
    await expect.poll(() => lists).toBe(1);
    await settle(page);
    await page.clock.runFor(15_000);
    await expect(pins(page)).toHaveCount(0);
    finish();
    await expect(pins(page)).toHaveAccessibleName(/One$/);
    expect(lists).toBe(1);
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});
