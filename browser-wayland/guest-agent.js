// Linux accepts concatenated compressed initramfs members. The small guest
// service is fetched only for boots that select it.
export async function guestBootImage(rootfs, agent, signal, extraLayers = []) {
  if (agent === "kwbox" && !extraLayers.length)
    return { initrd: rootfs, cmdline: "console=hvc0 rdinit=/opt/wayland/vm-init" };
  if (agent !== "odin" && agent !== "kwbox") throw new Error("Unknown Linux guest agent: " + agent);
  const parts = await Promise.all(
    [rootfs, ...(agent === "odin" ? [new URL("odin-guest/agent.cpio.gz", rootfs)] : []), ...extraLayers].map(
      async (url) => {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error("Downloading " + url.pathname + " failed: HTTP " + response.status);
        return new Uint8Array(await response.arrayBuffer());
      },
    ),
  );
  const initrd = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    initrd.set(part, offset);
    offset += part.length;
  }
  return { initrd, cmdline: "console=hvc0 rdinit=/opt/wayland/vm-init" + (agent === "odin" ? "-odin" : "") };
}
