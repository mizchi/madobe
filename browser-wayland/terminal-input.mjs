// The guest reads physical Wayland keycodes. Send the US Shift combinations
// explicitly so the PTY receives the same command as a person would type.
const shifted = {
  '"': "Quote", ">": "Period", "<": "Comma", "$": "Digit4", "%": "Digit5",
  "(": "Digit9", ")": "Digit0", ":": "Semicolon", "&": "Digit7", "!": "Digit1",
  "{": "BracketLeft", "}": "BracketRight", "|": "Backslash", "+": "Equal", "_": "Minus", "?": "Slash", "*": "Digit8",
};

export async function typeShellCommand(page, command) {
  for (const char of command) {
    if (shifted[char]) await page.keyboard.press("Shift+" + shifted[char]);
    else if (/^[A-Z]$/.test(char)) await page.keyboard.press("Shift+Key" + char);
    else await page.keyboard.type(char);
  }
}

/** Time physical input through the compositor, PTY, shell and back to foot.
 * The title is a terminal control sequence sent after the command's output. */
export async function measureShellReply(page, frame, expected, command, scanColor) {
  await frame.evaluate(({ expected, scanColor }) => {
    for (const name of ["probe-key", "probe-enter", "probe-title", "probe-paint"]) performance.clearMarks(name);
    const onKey = e => {
      if (!performance.getEntriesByName("probe-key").length) performance.mark("probe-key");
      if (e.key === "Enter") {
        performance.mark("probe-enter");
        window.removeEventListener("keydown", onKey, true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    const title = new MutationObserver(() => {
      if (document.title === expected) {
        performance.mark("probe-title");
        title.disconnect();
        if (scanColor) requestAnimationFrame(function scan() {
          // foot also maps its title bar and buttons as small subsurfaces.
          const canvases = [...document.querySelectorAll("#desktop canvas")];
          const canvas = canvases.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b);
          // The final line starts at column 1. Sample a vertical strip inside
          // its eight colored cells, regardless of the terminal grid size.
          const pixels = canvas.getContext("2d").getImageData(24, 0, 1, canvas.height).data;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] === scanColor[0] && pixels[i + 1] === scanColor[1] && pixels[i + 2] === scanColor[2]) {
              performance.mark("probe-paint");
              return;
            }
          }
          requestAnimationFrame(scan);
        });
      }
    });
    title.observe(document.querySelector("title"), { childList: true, subtree: true, characterData: true });
  }, { expected, scanColor });
  await typeShellCommand(page, command);
  await page.keyboard.press("Enter");
  await frame.waitForFunction(mark => performance.getEntriesByName(mark).length > 0, scanColor ? "probe-paint" : "probe-title");
  return frame.evaluate(scanColor => {
    const at = name => performance.getEntriesByName(name)[0].startTime;
    return {
      firstKeyToTitle: Math.round(at("probe-title") - at("probe-key")),
      enterToTitle: Math.round(at("probe-title") - at("probe-enter")),
      ...(scanColor && { enterToPaint: Math.round(at("probe-paint") - at("probe-enter")) }),
    };
  }, scanColor);
}

// A unique background on the last line proves that foot painted the tail of the output.
export function measureLongOutput(page, frame) {
  const color = [17, 151, 103];
  const command = "seq 1 2000 && printf '\\033[48;2;" + color.join(";") + "m        \\033[0m\\n\\033]2;printed\\007'";
  return measureShellReply(page, frame, "printed", command, color);
}
