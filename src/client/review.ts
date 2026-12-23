import { cleanName, type FrameToPage, type PageData, type PageToFrame } from "../shared.ts";
import { acceptPort } from "./handshake.ts";

const NAME_KEY = "af:name";
const POLL_MS = 60_000;
const QUIET_MS = 1000;
const SAME_KEY_PRESS_MS = 100;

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

const template = document.querySelector("template") as HTMLTemplateElement;
const frame = document.importNode(template.content, true).querySelector("iframe") as HTMLIFrameElement;
// On Back, a frame from the page's own HTML, or with the same name as before, gets its old address again.
frame.name = String(Math.random());
document.body.append(frame);

// Ends with the document that sent it, so whatever the frame shows next cannot listen.
let port: MessagePort | undefined;
const send = (message: PageToFrame) => port?.postMessage(message);

let frameAsked = false;
let quietUntil = 0;

function askName(forFrame: boolean) {
  if (dialog.open) return;
  frameAsked = forFrame;
  nameInput.value = name;
  dialog.returnValue = "";
  dialog.showModal();
  nameInput.select();
}

function showExpired() {
  clearInterval(polling);
  update.textContent = update.dataset.expired ?? "";
  load.textContent = load.dataset.reload ?? "";
  load.onclick = () => location.reload();
  load.hidden = false;
}

function receive({ data }: MessageEvent<FrameToPage | null>) {
  if (data?.type === "af:expired") showExpired();
  if (data?.type !== "af:need-name") return;
  if (name) send({ type: "af:name", name });
  // Otherwise an artifact that asks again at once could keep the dialog open for good.
  else if (performance.now() < quietUntil) send({ type: "af:name-cancelled" });
  else askName(true);
}

addEventListener("message", (event) => {
  const accepted = acceptPort(event, frame);
  if (!accepted) return;
  port?.close();
  port = accepted;
  port.onmessage = receive;
  const { locale, color, write } = page;
  send({ type: "af:init", name: name || null, locale, color, write });
});

nameButton.addEventListener("click", () => askName(false));
element("name-cancel").addEventListener("click", () => dialog.close());
dialog.addEventListener("submit", (event) => {
  const given = cleanName(nameInput.value);
  if (!given) return event.preventDefault();
  name = given;
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {}
  showName();
});
dialog.addEventListener("close", () => {
  // The browser returns focus to the name button, but not into the frame.
  if (frameAsked) frame.focus();
  if (dialog.returnValue === "save") send({ type: "af:name", name });
  else if (frameAsked) {
    quietUntil = performance.now() + QUIET_MS;
    send({ type: "af:name-cancelled" });
  }
});
showName();

// The name was changed in another tab.
addEventListener("storage", ({ key }) => {
  const given = storedName();
  if (key !== NAME_KEY || !given) return;
  name = given;
  showName();
  if (dialog.open) dialog.close("save");
  else send({ type: "af:name", name });
});

if (versions) {
  const [long, short] = document.querySelectorAll(".versions span");
  let keyAt = Number.NEGATIVE_INFINITY;

  const show = (version: string) => {
    versions.value = version;
    long.textContent = `${versions.ariaLabel} ${version}`;
    short.textContent = `v${version}`;
  };

  const reset = () => show(String(page.version));

  const openChosen = () => {
    const chosen = versions.value;
    if (chosen === String(page.version)) return;
    reset();
    location.assign(Number(chosen) === page.latest ? page.url : `${page.url}?v=${chosen}`);
  };

  versions.addEventListener("keydown", (event) => {
    const { key } = event;
    if (key === "Enter" && versions.value !== String(page.version)) {
      event.preventDefault();
      openChosen();
    }
    if (key === "Escape") reset();
    keyAt = key === "Enter" || key === " " || key === "Tab" ? Number.NEGATIVE_INFINITY : event.timeStamp;
  });
  versions.addEventListener("change", (event) => {
    // In a closed list every key press is a change, so those wait for Enter.
    if (event.timeStamp - keyAt < SAME_KEY_PRESS_MS) show(versions.value);
    else openChosen();
  });
  // Safari sends no change when the same version is typed again after a reset.
  versions.addEventListener("keyup", () => show(versions.value));
  versions.addEventListener("blur", reset);
  // Going back can restore the list as it was left.
  addEventListener("pageshow", reset);
}

load.onclick = () => location.assign(page.url);

async function checkLatest(): Promise<void> {
  if (document.hidden) return;
  try {
    const res = await fetch(`${page.url}/latest`);
    if (res.status === 401) return showExpired();
    if (res.status === 404) return clearInterval(polling);
    if (!res.ok) return;
    const { version }: { version: number } = await res.json();
    if (version <= page.latest || update.textContent) return;
    clearInterval(polling);
    update.textContent = update.dataset.text ?? "";
    load.hidden = false;
  } catch {
    // Offline or restarting: the next round tries again.
  }
}
const polling = setInterval(() => void checkLatest(), POLL_MS);
