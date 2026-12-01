// Keep a single writer across both VM providers. Their disk drivers share the
// same sparse block store. The page's lifetime also owns the browser lock.
export async function openGuestDisk(name, base, signal) {
  if (name === null) return { disks: [], release: async () => {} };
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name))
    throw new Error("Use 1–48 lowercase letters, digits or hyphens for the data disk");
  signal?.throwIfAborted();
  const id = "madobe-volume-" + name;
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
    const response = await fetch(new URL("guest-data.kwsparse.gz", base), { signal });
    if (!response.ok) throw new Error("Data disk template download failed: HTTP " + response.status);
    const template = new Uint8Array(await response.arrayBuffer());
    return { disks: [{ kind: "data", name: id, version: "v1", backend: "idb", template }], release };
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}
