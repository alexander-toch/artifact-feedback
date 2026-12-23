import { expect, test } from "vitest";
import { pickLocale, t } from "../src/i18n.ts";
import { cleanName, LOCALES } from "../src/shared.ts";

test.each([
  ["de-AT,de;q=0.9", "de"],
  ["pt-BR", "pt"],
  ["nl", "en"],
  [undefined, "en"],
  ["", "en"],
  ["nl, KO;q=0.8, fr;q=0.9", "fr"],
  ["ja;q=0, it;q=0.1", "it"],
  ["*", "en"],
  ["de;q=nonsense, es;q=0.5", "es"],
])("pickLocale(%j) is %s", (header, locale) => {
  expect(pickLocale(header)).toBe(locale);
});

test("every locale has every text, none empty", () => {
  const keys = Object.keys(t("en")).sort();
  for (const locale of LOCALES) {
    const texts = t(locale);
    expect(Object.keys(texts).sort()).toEqual(keys);
    for (const text of Object.values(texts)) expect(text.trim()).not.toBe("");
  }
});

test("a name is trimmed, loses control characters and ends at 80 characters", () => {
  expect(cleanName("  Dana \u0007\n")).toBe("Dana");
  expect(cleanName(" \t\u0000\u{E0041} ")).toBe("");
  expect(cleanName("Da\u{E0000}n\u{E007F}a")).toBe("Dana");
  expect(cleanName("👩".repeat(81))).toBe("👩".repeat(80));
  expect(cleanName(`${"a".repeat(79)} b`)).toBe("a".repeat(79));
});
