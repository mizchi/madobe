// Linux accepts concatenated compressed initramfs members. The small guest
// service is fetched only for boots that select it.
export async function guestBootImage(rootfs, agent, signal) {
  if (agent === "kwbox") return { initrd: rootfs, cmdline: "console=hvc0 rdinit=/opt/wayland/vm-init" };
  if (agent !== "odin") throw new Error("Unknown Linux guest agent: " + agent);
  const parts = await Promise.all(
    [rootfs, new URL("odin-guest/agent.cpio.gz", rootfs)].map(async (url) => {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error("Downloading " + url.pathname + " failed: HTTP " + response.status);
      return new Uint8Array(await response.arrayBuffer());
    }),
  );
  const initrd = new Uint8Array(parts[0].length + parts[1].length);
  initrd.set(parts[0]);
  initrd.set(parts[1], parts[0].length);
  return { initrd, cmdline: "console=hvc0 rdinit=/opt/wayland/vm-init-odin" };
}
