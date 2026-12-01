// The launcher and iframe can have different wall-clock origins. Timestamp both events on the parent clock.
export function observeLinuxLaunch(page) {
  return page.addInitScript(() => {
    if (window === parent) {
      document.addEventListener("click", event => {
        if (!event.target.closest?.('[data-launch="linux"]')) return;
        performance.clearMarks("launcher-click");
        performance.clearMeasures("launcher-to-shell");
        performance.mark("launcher-click");
      }, { capture: true });
    } else if (window.frameElement?.matches("iframe.linux-surface")) {
      const observer = new MutationObserver(() => {
        if (!document.querySelector("#status[data-shell]")) return;
        observer.disconnect();
        const clock = parent.performance;
        if (clock.getEntriesByName("launcher-click").length) clock.measure("launcher-to-shell", "launcher-click");
      });
      observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["data-shell"] });
    }
  });
}

export async function readLaunchTime(page) {
  const entry = await page.evaluate(() => performance.getEntriesByName("launcher-to-shell").at(-1)?.duration);
  if (entry === undefined) throw new Error("Missing launcher-to-shell timing");
  return Math.round(entry);
}
