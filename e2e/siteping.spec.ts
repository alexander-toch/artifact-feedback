import { readFileSync } from "node:fs";
import {
  artifactRoot,
  cards,
  comment,
  expect,
  open,
  openPanel,
  openThread,
  PLAIN,
  panel,
  publish,
  region,
  SITEPING,
  test,
  thread,
  threadIsReady,
} from "./helpers.ts";
import { html, section } from "./pages.ts";

const sources = ["src/client/widget.ts", "src/client/live.ts"];

const usedByWidget = () => {
  const code = sources.map((path) => readFileSync(path, "utf8")).join("\n");
  const strings = [...code.matchAll(/`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'/g)].map(
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- only one group matches
    ([, template, double, single]) => template?.replace(/="\$\{[^}]*\}"/g, "") ?? double ?? single,
  );
  return strings
    .flatMap((text) => text.split(", "))
    .filter((text) => /\.sp-|#sp-|^siteping-|siteping-m|\[data-/.test(text));
};

test("every name of SitePing's own that the widget and these tests rely on still exists", async ({
  page,
}) => {
  const names = [...new Set([...usedByWidget(), SITEPING.widget])];
  expect(names.length, "names found in the source").toBeGreaterThan(20);
  expect(names, "the names in template literals").toContain(".sp-card[data-feedback-id]");

  // The widget removes some of them as soon as they appear, so removals are watched too.
  const watch = `<script>
    const names = ${JSON.stringify(names)};
    const seen = new Set();
    const { remove } = Element.prototype;
    Element.prototype.remove = function () {
      for (const name of names) if (this.matches(name)) seen.add(name);
      remove.call(this);
    };
    const look = () => {
      const roots = [document, document.querySelector("${SITEPING.widget}").shadowRoot];
      for (const name of names) if (roots.some((root) => root.querySelector(name))) seen.add(name);
    };
  </script>`;
  const { url } = await publish(html("Names", section("Text"), watch));
  const look = () => artifactRoot(page).evaluate("look()");
  await open(page, url, { name: "Dana" });
  await comment(page, region(page, "Text"), "One");
  await openPanel(page);
  await cards(page).getByRole("checkbox").click();
  await look();
  await cards(page).getByRole("checkbox").click();
  await panel(page).getByRole("button", { name: "Keyboard shortcuts" }).click();
  await look();
  await page.keyboard.press("Escape");
  await openThread(page, "One");
  await look();
  await thread(page).getByRole("button", { name: "Resolve" }).click();
  await cards(page).filter({ hasText: "Resolved" }).click();
  await threadIsReady(page);
  await look();

  const missing: string[] = await artifactRoot(page).evaluate("names.filter((name) => !seen.has(name))");
  // Never shown here, so it can only be looked up in the code.
  const code = await (await fetch(`${PLAIN}/widget.js`)).text();
  if (!code.includes(SITEPING.namePrompt.slice(1))) missing.push(SITEPING.namePrompt);
  expect(
    missing,
    `SitePing has renamed or removed these. Look for the new names in node_modules/@siteping/widget and change them in ${sources.join(", ")} and SITEPING in e2e/helpers.ts. Until then the widget shows controls that do not work, or misses updates.`,
  ).toEqual([]);
});
