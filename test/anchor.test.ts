import { expect, test } from "vitest";
import { safeAnchor } from "../src/anchor.ts";

const REAL = { cssSelector: "main > p", xpath: "//p[1]", elementTag: "P" };
const NONE = { cssSelector: ":not(*)", xpath: "/..", elementTag: "" };

// Each as SitePing 0.12.7 writes it.
test.each([
  "//h1[@id='a b/(x)']",
  `//p[@id=concat('it',"'",'s')]`,
  `//p[@id=concat('',"'",'',"'",'')]/b[2]`,
  "//section[3]/div[1]/my-card[1]/svg[1]/g[2]/path[1]",
  "//html[1]",
  "/html/body",
  "/html/body/div[2]/p[1]",
  "./x-y[1]/p[@id='q']/größe.x[12]",
])("the path %s is kept", (xpath) => expect(safeAnchor({ ...REAL, xpath }).xpath).toBe(xpath));

test.each([
  "//*[count(//*[count(//*[count(//*)>0])>0])>0]",
  "//*",
  "//div",
  "//div[1]//div[1]",
  "/html/body//div[1]",
  ".//div[1]",
  "//div[1]/..",
  "//ancestor::div[1]",
  "//div[last()]",
  "//div[1][1]",
  "//@id[1]",
  "//a|//b[1]",
  "//a[1]|b[1]",
  "//a=b[1]",
  "//p[@id='a' or 'b'='b']",
  "//p[@id=concat('a',//p,'b')]",
  "//div[1] ",
  "//div[1]\n",
  "",
  `//div[1]${"/div[1]".repeat(7)}`,
])("the path %j is replaced", (xpath) =>
  expect(safeAnchor({ ...REAL, xpath })).toEqual({ ...REAL, xpath: NONE.xpath }),
);

test.each([
  "html",
  "#pricing",
  String.raw`#\31 st\:x`,
  String.raw`main > .md\:flex .größe`,
  'section > [aria-label="Buy\\ now\\,\\ \\"5\\ \\€\\""] b',
  '[role=""]',
  "tbody:nth-of-type(2) > tr:nth-child(14) td",
  "my-card:nth-of-type(1) >>> .title > h2",
])("the selector %s is kept", (cssSelector) =>
  expect(safeAnchor({ ...REAL, cssSelector }).cssSelector).toBe(cssSelector),
);

test.each([
  "*",
  ":nth-child(n of :nth-child(n of *))",
  "div:nth-child(n of *)",
  "p:has(b)",
  ":is(p, b)",
  "p:not(b)",
  "p, b",
  "p ~ b",
  "p + b",
  "p>b",
  '[role*="x"]',
  '[role="x" i]',
  '[role="a"b"]',
  "p  b",
  "p ",
  "p\n",
  "",
])("the selector %j is replaced", (cssSelector) =>
  expect(safeAnchor({ ...REAL, cssSelector })).toEqual({ ...REAL, cssSelector: NONE.cssSelector }),
);

// SitePing also searches the page for it.
test.each(["*", ":nth-child(n of *)", "p,b", "p b", "p:has(b)"])("the tag %s is replaced", (elementTag) =>
  expect(safeAnchor({ ...REAL, elementTag })).toEqual({ ...REAL, elementTag: NONE.elementTag }),
);

test("checking takes linear time, whatever is sent", () => {
  const parts = [
    "/a",
    "/a[1]",
    "//a[1]",
    "/a[@id='b']",
    "'",
    `',"'",'`,
    "a",
    ".a",
    "a ",
    ".a > ",
    "a >>> ",
    "#a.",
    "\\a ",
    "\\aaaaaa ",
    "\\",
    "[a",
    '[a="b"] ',
    "a:nth-child(1) ",
    "1",
    " ",
  ];
  const starts = ["", "/", ".", "/html/body", "//a[@id='", "//a[@id=concat('", '[a="'];
  const start = performance.now();
  for (const from of starts) {
    for (const part of parts) {
      const value = (from + part.repeat(2000)).slice(0, 1999);
      for (const end of ["", "!", "\n"]) {
        safeAnchor({ cssSelector: value + end, xpath: value + end, elementTag: value + end });
      }
    }
  }
  expect(performance.now() - start).toBeLessThan(1000);
});
