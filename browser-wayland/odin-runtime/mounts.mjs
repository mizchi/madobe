// Each connected Linux v9fs client gets its own Odin protocol instance and
// fid table. The selected browser filesystem can be shared by multiple mounts.
import { fsError, MemoryTree } from "./memory-fs.mjs";

function mountPath(path) {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((p) => p === "." || p === "..")
  )
    throw fsError("EINVAL", "Expected an absolute Linux mount point");
  const result = "/" + path.split("/").filter(Boolean).join("/");
  if (result === "/") throw fsError("EBUSY", "Cannot mount over the Linux root");
  return result;
}
let protocolModule;
function loadProtocol() {
  return (protocolModule ??= WebAssembly.compileStreaming(fetch(new URL("p9.wasm", import.meta.url))).catch(
    (error) => {
      protocolModule = undefined;
      throw error;
    },
  ));
}
async function serve(stream, module, exports, onEnd) {
  const reader = stream.readable.getReader(),
    writer = stream.writable.getWriter();
  let core,
    owner,
    storage,
    chunk = new Uint8Array(0),
    cursor = 0;
  const memory = () => core.memory.buffer;
  const fs = {
    attach(ptr, len) {
      const name = new TextDecoder().decode(new Uint8Array(memory(), ptr, len));
      const share = exports.get(name);
      if (!share || (owner && share !== owner) || (share.stream && share.stream !== stream)) return -13;
      owner = share;
      owner.stream = stream;
      storage = owner.tree.operations(memory, owner.readOnly, owner.stats);
      return owner.tree.root.id;
    },
  };
  for (const i of WebAssembly.Module.imports(module)) {
    if (i.module === "fs" && !(i.name in fs)) fs[i.name] = (...args) => storage[i.name](...args);
  }
  async function readInto(dst) {
    let offset = 0;
    while (offset < dst.length) {
      if (cursor === chunk.length) {
        const next = await reader.read();
        if (next.done) {
          if (offset) throw fsError("EIO", "Truncated 9P frame");
          return false;
        }
        chunk = next.value;
        cursor = 0;
      }
      const n = Math.min(chunk.length - cursor, dst.length - offset);
      dst.set(chunk.subarray(cursor, cursor + n), offset);
      offset += n;
      cursor += n;
    }
    return true;
  }
  try {
    core = (await WebAssembly.instantiate(module, { fs })).exports;
    const rx = new Uint8Array(memory(), core.p9_input(), 131072);
    const tx = new Uint8Array(memory(), core.p9_output(), 131072);
    const header = new DataView(rx.buffer, rx.byteOffset, 4);
    while (await readInto(rx.subarray(0, 4))) {
      const size = header.getUint32(0, true);
      if (size < 7 || size > rx.length || !(await readInto(rx.subarray(4, size))))
        throw fsError("EIO", "Invalid 9P frame");
      const n = core.p9_dispatch(size);
      if (!n) throw fsError("EIO", "Invalid 9P message size");
      if (owner) {
        owner.stats.requests++;
        if (tx[4] === 7) owner.stats.errors++;
      }
      await writer.write(tx.slice(0, n));
    }
  } finally {
    core?.p9_reset();
    reader.releaseLock();
    writer.releaseLock();
    stream.close();
    if (owner) onEnd(owner);
  }
}
export async function mountService(vm, signal) {
  const module = await loadProtocol();
  signal.throwIfAborted();
  const listener = vm.vsock.listen(564),
    exports = new Map(),
    mounts = new Map(),
    clients = new Set();
  let next = 1;
  function forget(share) {
    exports.delete(share.name);
    mounts.delete(share.path);
    share.mounted = false;
  }
  signal.addEventListener(
    "abort",
    () => {
      listener.close();
      for (const client of clients) client.close();
      for (const share of mounts.values()) forget(share);
    },
    { once: true },
  );
  (async () => {
    for await (const stream of listener) {
      clients.add(stream);
      serve(stream, module, exports, forget)
        .catch((error) => {
          if (!signal.aborted && error.code !== "EPIPE") console.warn("9P connection closed", error);
        })
        .finally(() => clients.delete(stream));
    }
  })().catch((error) => {
    if (!signal.aborted) console.warn("9P listener ended", error);
  });
  async function run(cmd, args) {
    const p = await vm.exec(cmd, args);
    if (p.exitCode !== 0) {
      const message = p.stderr || p.stdout || "Linux helper exited " + p.exitCode;
      const code = /busy|errno 16/i.test(message) ? "EBUSY" : "EIO";
      throw fsError(code, message.trim());
    }
  }
  return {
    mounts,
    async mount(path, source, { readOnly = false } = {}) {
      path = mountPath(path);
      signal.throwIfAborted();
      if (mounts.has(path)) throw fsError("EBUSY", "Mount already exists: " + path);
      const tree = source instanceof MemoryTree ? source : new MemoryTree(source);
      const share = {
        path,
        tree,
        readOnly,
        mounted: false,
        name: "fs" + next++,
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          if (!share.mounted) return;
          await run("umount", [path]);
          forget(share);
          share.stream?.close();
        },
      };
      exports.set(share.name, share);
      mounts.set(path, share);
      try {
        const cmd =
          'if test -x /opt/wayland/madobe-mount9p; then exec /opt/wayland/madobe-mount9p "$@"; else exec /usr/bin/kwbox 9p "$@"; fi';
        await run("sh", ["-ec", cmd, "sh", share.name, path, ...(readOnly ? ["ro"] : [])]);
        if (!share.stream) throw fsError("EIO", "Linux mounted without attaching 9P");
        share.mounted = true;
        return share;
      } catch (error) {
        forget(share);
        share.stream?.close();
        throw error;
      }
    },
  };
}
