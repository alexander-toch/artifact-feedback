import { loadLocale } from "@siteping/widget";
import { expect, test } from "vitest";
import { withoutLibraryName } from "../src/client/labels.ts";
import type { Locale } from "../src/shared.ts";

const LABELS: Record<Locale, [string, string]> = {
  en: ["Feedback menu", "Feedback panel"],
  fr: ["Menu feedback", "Panneau de feedback"],
  de: ["Feedback-Menü", "Feedback-Panel"],
  es: ["Menú de comentarios", "Panel de comentarios"],
  it: ["Menu feedback", "Pannello feedback"],
  pt: ["Menu de feedback", "Painel de feedback"],
  ru: ["Меню обратной связи", "Панель обратной связи"],
  ja: ["フィードバックメニュー", "フィードバックパネル"],
  ko: ["피드백 메뉴", "피드백 패널"],
};

test.each(Object.entries(LABELS))("%s labels lose the library's name", async (locale, [menu, panel]) => {
  const texts = (await loadLocale(locale)) ?? {};
  expect(withoutLibraryName(texts["fab.aria"] ?? "")).toBe(menu);
  expect(withoutLibraryName(`${texts["fab.aria"]}, 3`)).toBe(`${menu}, 3`);
  expect(withoutLibraryName(texts["panel.ariaLabel"] ?? "")).toBe(panel);
  for (const plain of [menu, panel]) expect(withoutLibraryName(plain)).toBe(plain);
  // Any other text with the name would need a look at how it reads without it.
  const named = Object.keys(texts).filter((key) => /siteping/i.test(texts[key as keyof typeof texts] ?? ""));
  expect(named.sort()).toEqual(["fab.aria", "panel.ariaLabel"]);
});
