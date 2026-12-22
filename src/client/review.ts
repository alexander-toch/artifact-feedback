import { cleanName, type FrameToPage, type PageData, type PageToFrame } from "../shared.ts";

const NAME_KEY = "af:name";
const POLL_MS = 60_000;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const page: PageData = JSON.parse(document.body.dataset.page ?? "");
const nameButton = element<HTMLButtonElement>("name");
const dialog = element<HTMLDialogElement>("name-dialog");
const nameInput = element<HTMLInputElement>("name-input");
const versions = element<HTMLSelectElement>("version") as HTMLSelectElement | null;
const update = element("update");
const load = element<HTMLButtonElement>("load");

function storedName(): string {
  try {
    return cleanName(localStorage.getItem(NAME_KEY) ?? "");
  } catch {
    return "";
  }
}

// Kept here as well, because storage can be blocked.
let name = storedName();

function showName() {
  nameButton.hidden = !name;
  nameButton.textContent = name;
  nameButton.title = nameButton.dataset.label ?? "";
  nameButton.setAttribute("aria-label", `${name}, ${nameButton.dataset.label}`);
}

// Looked up late: the frame comes after this script in the page.
const frame = () => document.querySelector("iframe");

// The frame has an opaque origin, which only "*" can address.
const send = (message: PageToFrame) => frame()?.contentWindow?.postMessage(message, "*");

function askName() {
  if (dialog.open) return;
  nameInput.value = name;
  dialog.showModal();
  nameInput.select();
}

addEventListener("message", (event: MessageEvent<FrameToPage | null>) => {
  if (event.source !== frame()?.contentWindow || event.origin !== "null") return;
  if (event.data?.type === "af:ready") {
    const { locale, color, write } = page;
    send({ type: "af:init", name: name || null, locale, color, write });
  } else if (event.data?.type === "af:need-name") {
    if (name) send({ type: "af:name", name });
    else askName();
  }
});

nameButton.addEventListener("click", askName);
element("name-cancel").addEventListener("click", () => dialog.close());
dialog.addEventListener("submit", (event) => {
  const given = cleanName(nameInput.value);
  if (!given) return event.preventDefault();
  name = given;
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {}
  showName();
  send({ type: "af:name", name });
});
// The browser returns focus to the name button, but not into the frame.
dialog.addEventListener("close", () => {
  if (document.activeElement !== nameButton) frame()?.focus();
});
showName();

versions?.addEventListener("change", () => {
  const chosen = versions.value;
  // Going back can restore this page as it was left.
  versions.value = String(page.version);
  location.assign(Number(chosen) === page.latest ? page.url : `${page.url}?v=${chosen}`);
});

load.addEventListener("click", () => location.assign(page.url));

const polling = setInterval(async () => {
  if (document.hidden) return;
  try {
    const res = await fetch(`${page.url}/latest`);
    if (res.status === 401 || res.status === 404) return clearInterval(polling);
    if (!res.ok) return;
    const { version }: { version: number } = await res.json();
    if (version <= page.latest) return;
    clearInterval(polling);
    update.textContent = update.dataset.text ?? "";
    load.hidden = false;
  } catch {
    // Offline or restarting: the next round tries again.
  }
}, POLL_MS);
