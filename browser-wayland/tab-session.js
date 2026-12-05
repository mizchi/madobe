const database = "madobe-wayland";
const records = "sessions";
const metadata = "metadata";
const launchKeys = ["runtime", "agent", "cpu", "cpus", "jit", "cpujit", "memory", "buffers", "keymap", "disk"];

export function launchOptions(params) {
  return Object.fromEntries(launchKeys.filter(key => params.has(key)).map(key => [key, params.get(key)]));
}

function describe(record) {
  if (record?.version !== 1 || !record.snapshot || !record.tty || !Array.isArray(record.windows)) return;
  let profile;
  try { profile = JSON.parse(record.profile); } catch { return; }
  if (!Array.isArray(profile) || ![7, 8].includes(profile.length)) return;
  const [runtime, agent, cpu, memory, jit, cpujit, disk, cpus = 1] = profile;
  const options = launchOptions(new URLSearchParams(record.options));
  Object.assign(options, {
    runtime, agent, cpu, memory: String(memory), jit: jit ? "1" : "0", cpujit: cpujit ? "1" : "0",
    buffers: "session",
  });
  if (cpus === 1) delete options.cpus;
  else options.cpus = String(cpus);
  if (disk === null) delete options.disk;
  else options.disk = disk;
  return {
    savedAt: record.savedAt ?? null,
    diskName: disk,
    windowCount: record.windows.length,
    options,
  };
}

async function transaction(mode, action, signal) {
  signal?.throwIfAborted();
  const opening = indexedDB.open(database, 2);
  opening.onupgradeneeded = event => {
    if (event.oldVersion < 1) opening.result.createObjectStore(records);
    opening.result.createObjectStore(metadata);
  };
  const db = await new Promise((resolve, reject) => {
    let blocked = false;
    opening.onsuccess = () => blocked ? opening.result.close() : resolve(opening.result);
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => {
      blocked = true;
      reject(new Error("Wayland の保存領域を開けませんでした。"));
    };
  });
  try {
    signal?.throwIfAborted();
    const tx = db.transaction([records, metadata], mode, { durability: "strict" });
    const abort = () => { try { tx.abort(); } catch {} };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = action(tx.objectStore(records), tx.objectStore(metadata));
      return await new Promise((resolve, reject) => {
        tx.onabort = () => reject(tx.error ?? signal?.reason ?? new Error("Wayland の保存が中断されました。"));
        tx.oncomplete = () => resolve(result());
      });
    } catch (error) {
      abort();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  } finally {
    db.close();
  }
}

export async function readTabSessionMetadata(scope) {
  if (!globalThis.indexedDB) return;
  return transaction("readonly", (store, index) => {
    const entry = index.get(scope);
    let legacy;
    entry.onsuccess = () => { if (!entry.result) legacy = store.get(scope); };
    return () => {
      const saved = entry.result ?? describe(legacy?.result);
      // Existing metadata omits the CPU count for single-CPU sessions.
      return saved && { ...saved, options: { cpus: "1", ...saved.options } };
    };
  });
}

// A second tab may run its own VM but cannot consume or replace this tab's checkpoint.
export async function openTabSession(scope, signal) {
  if (!navigator.locks || !globalThis.indexedDB) return;
  signal.throwIfAborted();
  const ready = Promise.withResolvers(), hold = Promise.withResolvers();
  signal.addEventListener("abort", hold.resolve, { once: true });
  const holding = navigator.locks.request("madobe-wayland:" + scope, { ifAvailable: true }, lock => {
    ready.resolve(Boolean(lock));
    if (lock) return hold.promise;
  });
  holding.catch(ready.reject);
  if (!await ready.promise) return;
  return {
    async read() {
      const record = await transaction("readonly", store => {
        const entry = store.get(scope);
        return () => entry.result;
      }, signal);
      if (describe(record)) return record;
    },
    write(record, commitSignal) {
      const entry = { ...record, version: 1, savedAt: Date.now() };
      return transaction("readwrite", (store, index) => {
        store.put(entry, scope);
        index.put(describe(entry), scope);
        return () => {};
      }, commitSignal);
    },
    consume() {
      return transaction("readwrite", (store, index) => {
        store.delete(scope);
        index.delete(scope);
        return () => {};
      }, signal);
    },
  };
}
