const rows = [
  [["Backquote", ..."1234567890".split("").map(n => "Digit" + n), "Minus", "Equal"], "`1234567890-=", "~!@#$%^&*()_+", "`1234567890[]"],
  [[..."QWERTYUIOP".split("").map(c => "Key" + c), "BracketLeft", "BracketRight", "Backslash"], "qwertyuiop[]\\", "QWERTYUIOP{}|", "',.pyfgcrl/=\\"],
  [[..."ASDFGHJKL".split("").map(c => "Key" + c), "Semicolon", "Quote"], "asdfghjkl;'", 'ASDFGHJKL:"', "aoeuidhtns-"],
  [[..."ZXCVBNM".split("").map(c => "Key" + c), "Comma", "Period", "Slash"], "zxcvbnm,./", "ZXCVBNM<>?", ";qjkxbmwvz"],
];
const us = new Map();
for (const [codes, plain, shifted] of rows) {
  for (const [i, code] of codes.entries()) {
    us.set(plain[i], code);
    us.set(shifted[i], code);
  }
}
const dvorak = new Map(rows.flatMap(([codes, , , keys]) => codes.map((code, i) => [code, us.get(keys[i])])));

// The pinned relay always advertises a US keymap. Translate only the code seen
// by its IME sink, keeping native modifiers, composition and the physical keyup.
export function installKeyboardLayout(desktop, layout, signal) {
  if (layout === "us") return;
  const held = new Map();
  const options = { capture: true, signal };
  document.addEventListener("keydown", event => {
    if (!desktop.contains(event.target) || !event.target.isContentEditable || event.isComposing || event.keyCode === 229) return;
    const physical = event.code;
    if (!dvorak.has(physical)) return;
    const code = held.get(physical) ?? (layout === "dvorak" ? dvorak.get(physical) : us.get(event.key)) ?? physical;
    if (code === physical) return;
    held.set(physical, code);
    Object.defineProperty(event, "code", { value: code });
  }, options);
  document.addEventListener("keyup", event => {
    const code = held.get(event.code);
    if (!code) return;
    held.delete(event.code);
    Object.defineProperty(event, "code", { value: code });
  }, options);
  window.addEventListener("blur", () => held.clear(), { signal });
}
