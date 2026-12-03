let language = "ja";
const translated = new Map();
const ariaLabels = new Map();

export const text = (ja, en) => language === "en" ? en : ja;

export function setText(element, ja, en) {
  translated.set(element, [ja, en]);
  element.textContent = text(ja, en);
}

export function setLabel(element, ja, en) {
  ariaLabels.set(element, [ja, en]);
  element.setAttribute("aria-label", text(ja, en));
}

export function setLocale(next) {
  language = next === "en" ? "en" : "ja";
  document.documentElement.lang = language;
  for (const [element, pair] of translated) element.textContent = text(...pair);
  for (const [element, pair] of ariaLabels) element.setAttribute("aria-label", text(...pair));
}

export function bindLocale() {
  for (const element of document.querySelectorAll("[data-en]")) {
    translated.set(element, [element.textContent, element.dataset.en]);
  }
  for (const element of document.querySelectorAll("[data-en-label]")) {
    ariaLabels.set(element, [element.getAttribute("aria-label"), element.dataset.enLabel]);
  }
  const frame = window.frameElement;
  setLocale(frame?.lang || new URLSearchParams(location.search).get("lang"));
  if (frame) frame.madobeSetLocale = setLocale;
}
