const form = document.querySelector("#checkout");
const pages = [...document.querySelectorAll("[data-route]")];
const steps = document.querySelector(".steps");
const bag = document.querySelector(".bag");
const money = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

const show = (selector, text) => {
  for (const element of document.querySelectorAll(selector)) element.textContent = text;
};

function updateTotals() {
  let subtotal = 0;
  for (const item of bag.children) {
    const { item: name, price } = item.dataset;
    const count = Number(item.querySelector("output").value);
    item.querySelector('[data-step="-1"]').disabled = count === 1;
    subtotal += count * price;
    show(`[data-count="${name}"]`, count);
    show(`[data-line="${name}"]`, money.format((count * price) / 100));
  }
  const delivery = Number(form.elements.delivery.value);
  const total = subtotal + delivery;
  show('[data-sum="subtotal"]', money.format(subtotal / 100));
  show('[data-sum="delivery"]', money.format(delivery / 100));
  show('[data-sum="total"]', money.format(total / 100));
  show('[data-sum="tax"]', money.format(total / 6 / 100));
}

function openPage() {
  const page = pages.find(({ dataset }) => dataset.route === location.hash) ?? pages[1];
  for (const other of pages) other.hidden = other !== page;
  for (const [index, { firstElementChild: step }] of [...steps.children].entries()) {
    if (pages[index] === page) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  }
  return page;
}

bag.addEventListener("click", ({ target }) => {
  const step = target.closest("[data-step]");
  if (!step) return;
  const output = step.parentElement.querySelector("output");
  output.value = Math.max(1, Number(output.value) + Number(step.dataset.step));
  updateTotals();
});

form.addEventListener("change", updateTotals);
form.addEventListener("submit", (event) => {
  event.preventDefault();
  location.hash = "#/done";
});

addEventListener("hashchange", ({ oldURL }) => {
  const page = openPage();
  if (!oldURL.includes("#")) return;
  page.querySelector("h1").focus();
  scrollTo(0, 0);
});

// Comments belong to a route, so the first page needs its own from the start.
if (!location.hash) location.replace("#/checkout");
openPage();
updateTotals();
