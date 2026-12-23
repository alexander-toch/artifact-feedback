import { initSiteping } from "@siteping/widget";
import {
  DEFAULT_COLOR,
  type FrameHello,
  type FrameToPage,
  GRANT_HEADER,
  MAX_COMMENT,
  type PageToFrame,
  PLACEHOLDER_EMAIL,
} from "../shared.ts";
import { withoutLibraryName } from "./labels.ts";
import { keepLive } from "./live.ts";
import { namePrompt } from "./name-prompt.ts";
import { pagePath, readGrant } from "./page-path.ts";
import { snapToSections } from "./snap.ts";
import { expired } from "./xhr.ts";

type Init = Extract<PageToFrame, { type: "af:init" }>;

// SitePing puts its form, pins and overlay into the artifact's own document.
const SURFACES = '[data-siteping-ignore="true"], #siteping-markers, #sp-tooltip';
const STRONG = "#a#b#c#d#e";
// Keeps the artifact's CSS off the widget. SitePing styles its parts inline, which still wins over this.
const SHIELD = `
:is(${SURFACES}, ${STRONG}) { all: initial; box-sizing: border-box }
:is(${SURFACES}, ${STRONG}) :not(svg, svg *) { all: revert; box-sizing: border-box }
:is(${SURFACES}, ${STRONG}) :is(svg, svg *), :is(siteping-widget, ${STRONG}) { all: revert-layer }`;

// "Mine" needs storage, which a sandboxed page does not have. The browser is not stored; the path is its icon.
const NEVER_WORKS = [".sp-mine-toggle", '.sp-detail-meta-row:has(path[d^="M12 2a15.3"])'];
const NEEDS_WRITE = [
  '[data-item-id="annotate"]',
  ".sp-thread-input",
  ".sp-thread-foot",
  '[data-action="resolve"]',
  ".sp-detail-btn-resolve",
  ".sp-detail-btn-reopen",
];

function warn(error: unknown): void {
  console.warn("Comments are not available on this page.", error);
}

function shield(): void {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(SHIELD);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

function tidy(root: ShadowRoot, write: boolean): void {
  const controls = (write ? NEVER_WORKS : [...NEVER_WORKS, ...NEEDS_WRITE]).join();
  const shortcuts = write ? ["D"] : ["D", "R", "X"];
  const run = () => {
    for (const control of root.querySelectorAll(controls)) control.remove();
    for (const key of root.querySelectorAll(".sp-kbd")) {
      if (shortcuts.includes(key.textContent)) key.closest(".sp-shortcuts-row")?.remove();
    }
    // Only these two: the labels of comments contain what reviewers wrote.
    for (const part of root.querySelectorAll(".sp-fab, .sp-panel")) {
      const plain = withoutLibraryName(part.ariaLabel ?? "");
      // Every write runs this again.
      if (plain !== part.ariaLabel) part.ariaLabel = plain;
    }
  };
  run();
  new MutationObserver(run).observe(root, {
    childList: true,
    subtree: true,
    attributeFilter: ["aria-label"],
  });
}

// On the root element, because every copy of this script has variables of its own.
const STARTED = Symbol.for("artifact-feedback");

// Longer than SitePing waits before it looks again for the place of a pin it did not find.
const PIN_RETRY_MS = 3200;

function followArtifact(parts: Element[], host: Element): void {
  let frame = 0;
  let retry = 0;
  const root = document.documentElement;
  new MutationObserver((records, observer) => {
    // After document.open() this widget has no listeners left, and the new page brings its own.
    if (document.documentElement !== root && STARTED in document.documentElement) {
      cancelAnimationFrame(frame);
      observer.disconnect();
      for (const part of parts) part.remove();
      return;
    }
    // An artifact that writes its whole body anew takes the widget with it.
    if (!frame && parts.some((part) => !part.isConnected)) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the body can be gone
        for (const part of parts) if (!part.isConnected) document.body?.append(part);
      });
    }
    // SitePing looks again only at the next event, and a page that has finished loading may send none.
    // Our event makes SitePing redraw its highlight, which would otherwise ask for the next one.
    if (
      retry ||
      records.every(({ target }) => target instanceof Element && target.closest("#siteping-markers"))
    )
      return;
    retry = window.setTimeout(() => {
      retry = 0;
      host.dispatchEvent(new Event("animationend"));
    }, PIN_RETRY_MS);
  }).observe(document, { childList: true, subtree: true });
}

function start(
  { name, locale, color, write }: Init,
  port: MessagePort,
  { grant, artifactId }: ReturnType<typeof readGrant>,
): void {
  const headers = { [GRANT_HEADER]: grant };
  const prompt = namePrompt(name, () => port.postMessage({ type: "af:need-name" } satisfies FrameToPage));
  let openedId: string | undefined;

  port.onmessage = ({ data }: MessageEvent<PageToFrame>) => {
    if (data.type === "af:name") prompt.answered(data.name);
    if (data.type === "af:name-cancelled") prompt.answered();
  };

  const onFocus = (event: Event, host?: Element) => {
    const path = event.composedPath().filter((node) => node instanceof Element);
    const surface = host ?? path.find((node) => node.matches(`siteping-widget, ${SURFACES}`));
    const field = path[0] instanceof HTMLTextAreaElement ? path[0] : null;
    if (field && surface) field.maxLength = MAX_COMMENT;
    prompt.focused(field, surface);
  };
  // Before SitePing's own listener, which hides focus changes while the artifact shows a dialog.
  addEventListener("focusin", (event) => onFocus(event), true);

  shield();
  const before = new Set(document.body.children);
  // oxlint-disable-next-line typescript/unbound-method -- only run with call()
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    return attach.call(this, { ...init, mode: "open" });
  };
  let widget: ReturnType<typeof initSiteping>;
  try {
    widget = initSiteping({
      endpoint: `${location.origin}/api/siteping`,
      projectName: artifactId,
      headers,
      forceShow: true,
      locale,
      accentColor: color ?? DEFAULT_COLOR,
      readOnly: !write,
      getPageScope: () => ({ url: pagePath(location.pathname, location.hash, grant), urlPattern: null }),
      get identity() {
        return { name: prompt.author, email: PLACEHOLDER_EMAIL };
      },
      // Never shown. It only tells which comment SitePing is drawing.
      panelActions: [
        {
          id: "opened",
          label: "opened",
          visible: ({ id }) => {
            openedId = id;
            return false;
          },
          onAction: () => {},
        },
      ],
    });
  } finally {
    Element.prototype.attachShadow = attach;
  }

  const parts = [...document.body.children].filter((element) => !before.has(element));
  const host = parts.find((element) => element.localName === "siteping-widget");
  const root = host?.shadowRoot;
  if (!host || !root) throw new Error("The comment widget did not start");
  // A move inside the panel does not leave its shadow root.
  root.addEventListener("focusin", (event) => onFocus(event, host), true);
  tidy(root, write);
  if (write) snapToSections(SURFACES);
  followArtifact(parts, host);
  keepLive({ widget, root, headers, openedId: () => openedId, onReplaced: prompt.replaced });
  void expired.then(() => port.postMessage({ type: "af:expired" } satisfies FrameToPage));
}

function connect(page: Window): void {
  // A router in the artifact may have replaced the address already, but not the record of the page load.
  const access = readGrant(
    () => performance.getEntriesByType("navigation")[0].name,
    () => location.href,
  );
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }: MessageEvent<PageToFrame>) => {
    if (data.type !== "af:init") return;
    try {
      start(data, port1, access);
    } catch (error) {
      warn(error);
    }
  };
  const hello: FrameHello = { type: "af:ready", grant: access.grant };
  page.postMessage(hello, location.origin, [port2]);
}

try {
  // top and not parent: scripts can overwrite parent, and the review page is always the top window.
  if (top && top !== window && !(STARTED in document.documentElement)) {
    Object.assign(document.documentElement, { [STARTED]: true });
    connect(top);
  }
} catch (error) {
  warn(error);
}
