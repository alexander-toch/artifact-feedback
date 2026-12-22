import { html } from "hono/html";
import type { Config } from "./config.ts";
import { SANDBOX } from "./content.ts";
import { t } from "./i18n.ts";
import { DEFAULT_COLOR, type Locale, MAX_NAME, type PageData } from "./shared.ts";

type Html = ReturnType<typeof html>;
type Frame = { brand: Config["brand"]; locale: Locale; nonce: string };

const LOGO_URL = "/brand/logo";
const AA = 4.5;
const SURFACE = { light: "#f6f6f6", dark: "#1e1e1e" };

const channels = (color: string) => [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));

function luminance(color: string): number {
  const [r, g, b] = channels(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [darker, lighter] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (lighter + 0.05) / (darker + 0.05);
}

const mix = (color: string, target: string, share: number) => {
  const to = channels(target);
  const mixed = channels(color).map((from, i) => Math.round(from + (to[i] - from) * share));
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
};

function readableOn(surface: string, color: string, target: string) {
  let ink = color;
  for (let share = 0.05; contrast(ink, surface) < AA; share += 0.05) ink = mix(color, target, share);
  return { surface, ink };
}

export const accentColors = (color: string) => ({
  onAccent: contrast(color, "#ffffff") >= AA ? "#ffffff" : "#000000",
  light: readableOn(SURFACE.light, color, "#000000"),
  dark: readableOn(SURFACE.dark, color, "#ffffff"),
  underWhite: readableOn("#ffffff", color, "#000000").ink,
});

function layout({ brand, locale, nonce }: Frame, title: string, body: Html): Html {
  const color = brand.color ?? DEFAULT_COLOR;
  const { onAccent, light, dark } = accentColors(color);
  return html`<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${brand.logo ? html`<link rel="icon" href="${LOGO_URL}">` : ""}
<link rel="stylesheet" href="/review.css">
<style nonce="${nonce}">:root{--accent:${color};--on-accent:${onAccent};--ink:light-dark(${light.ink},${dark.ink});--surface:light-dark(${light.surface},${dark.surface})}</style>
</head>
${body}
</html>
`;
}

const brandMark = ({ name, logo }: Config["brand"]) =>
  name || logo
    ? html`<div class="brand">
${logo ? html`<img src="${LOGO_URL}" alt="">` : ""}
${name ? html`<span>${name}</span>` : ""}
</div>`
    : "";

const withBrand = (title: string, { name }: Config["brand"]) => (name ? `${title} · ${name}` : title);

const smallPage = (frame: Frame, title: string, content: Html) =>
  layout(
    frame,
    withBrand(title, frame.brand),
    html`<body class="small">
<header class="bar">${brandMark(frame.brand)}</header>
<main>${content}</main>
</body>`,
  );

export function notFoundPage(frame: Frame): Html {
  const texts = t(frame.locale);
  return smallPage(
    frame,
    texts.notFoundTitle,
    html`<h1>${texts.notFoundTitle}</h1>
<p>${texts.notFoundText}</p>`,
  );
}

export function passwordPage(frame: Frame, form: { action: string; version?: string; error?: string }): Html {
  const texts = t(frame.locale);
  const { action, version, error } = form;
  return smallPage(
    frame,
    texts.password,
    html`<form method="post" action="${action}">
<h1><label for="password">${texts.password}</label></h1>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus${
      error ? html` aria-invalid="true" aria-describedby="error"` : ""
    }>
${error ? html`<p id="error" class="error" role="alert">${error}</p>` : ""}
${version ? html`<input type="hidden" name="v" value="${version}">` : ""}
<button class="primary">${texts.open}</button>
</form>`,
  );
}

export function artifactPage(
  frame: Frame,
  artifact: { title: string; versions: { number: number }[]; grant: string },
  data: PageData,
): Html {
  const texts = t(frame.locale);
  const { title, versions, grant } = artifact;
  const { version, latest } = data;

  const option = ({ number }: { number: number }) =>
    html`<option value="${number}"${number === version ? html` selected` : ""}>${texts.version} ${number}${
      number === latest ? ` (${texts.latest})` : ""
    }</option>`;

  // The script comes before the frame, so that it is listening when the frame says it is ready.
  return layout(
    frame,
    withBrand(title, frame.brand),
    html`<body data-page="${JSON.stringify(data)}">
<header class="bar">
${brandMark(frame.brand)}
<h1 title="${title}">${title}</h1>
${
  versions.length > 1
    ? html`<div class="versions">
<span class="long" aria-hidden="true">${texts.version} ${version}</span>
<span class="short" aria-hidden="true">v${version}</span>
<select id="version" aria-label="${texts.version}" autocomplete="off">
${versions.toReversed().map(option)}
</select>
</div>`
    : ""
}
<button id="name" class="quiet" type="button" data-label="${texts.changeName}" hidden></button>
<div class="notes">
${version < latest ? html`<p class="note">${texts.readOnly}</p>` : ""}
<p id="update" role="status" data-text="${texts.newVersion}" data-expired="${texts.expired}"></p>
<button id="load" class="primary" type="button" data-reload="${texts.reload}" hidden>${texts.load}</button>
</div>
</header>
<dialog id="name-dialog" aria-labelledby="name-label" aria-describedby="name-hint">
<form method="dialog">
<h2><label id="name-label" for="name-input">${texts.yourName}</label></h2>
<input id="name-input" autocomplete="name" maxlength="${MAX_NAME}" pattern=".*\\S.*" required autofocus aria-describedby="name-hint">
<p id="name-hint">${texts.nameHint}</p>
<div class="actions">
<button id="name-cancel" class="quiet" type="button">${texts.cancel}</button>
<button class="primary" value="save">${texts.save}</button>
</div>
</form>
</dialog>
<script src="/review.js"></script>
<iframe src="/c/${grant}/" title="${title}" sandbox="${SANDBOX}"></iframe>
</body>`,
  );
}
