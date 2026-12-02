// Keep a single writer across both VM providers. Their disk drivers share the
// same sparse block store. The page's lifetime also owns the browser lock.
function volumeId(name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(name))
    throw new Error("ディスク名には半角小文字・数字・ハイフンを 1〜48 文字使えます");
  return "madobe-volume-" + name;
}

async function volumeSpec(id, base, signal) {
  const response = await fetch(new URL("guest-data.kwsparse.gz", base), { signal });
  if (!response.ok) throw new Error("Data disk template download failed: HTTP " + response.status);
  return { kind: "data", name: id, version: "v1", backend: "idb", template: new Uint8Array(await response.arrayBuffer()) };
}

export async function manageVolume(name, action, file) {
  const id = volumeId(name);
  return navigator.locks.request(id, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error("ディスクを使用中です。Linux をシャットダウンしてから操作してください");
    const { offlineVolume } = await import("./odin-runtime/disk.mjs");
    return offlineVolume(await volumeSpec(id, import.meta.url), action, file);
  });
}

export async function openGuestDisk(name, base, signal) {
  if (name === null) return { disks: [], release: async () => {} };
  signal?.throwIfAborted();
  const id = volumeId(name);
  const acquired = Promise.withResolvers();
  const released = Promise.withResolvers();
  const holding = navigator.locks.request(id, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error("Data disk " + name + " is open in another Linux VM");
    acquired.resolve();
    return released.promise;
  });
  holding.catch(acquired.reject);
  function release() {
    released.resolve();
    signal?.removeEventListener("abort", release);
    return holding;
  }
  signal?.addEventListener("abort", release, { once: true });
  try {
    await acquired.promise;
    signal?.throwIfAborted();
    return { disks: [await volumeSpec(id, base, signal)], release };
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}
