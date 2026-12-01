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
async function serve(stream, module, exports, onEnd, restoring) {
  const reader = stream.readable.getReader(),
    writer = stream.writable.getWriter();
  let core,
    owner,
    storage,
    chunk = new Uint8Array(0),
    cursor = 0,
    inFrame = false,
    saving;
  const memory = () => core.memory.buffer;
  function attach(share) {
    owner = share;
    owner.stream = stream;
    storage = owner.tree.operations(memory, owner.readOnly, owner.stats);
    owner.save = () => {
      if (inFrame || cursor !== chunk.length)
        throw fsError("EBUSY", "9P request still in flight at " + owner.path);
      saving = [];
      try {
        const msize = core.p9_visit();
        return {
          name: owner.name,
          msize,
          fids: saving,
          conn: { id: stream.socketId, localPort: stream.localPort, remotePort: stream.remotePort },
        };
      } finally {
        saving = undefined;
      }
    };
  }
  const fs = {
    attach(ptr, len) {
      const name = new TextDecoder().decode(new Uint8Array(memory(), ptr, len));
      const share = exports.get(name);
      if (!share || (owner && share !== owner) || (share.stream && share.stream !== stream)) return -13;
      attach(share);
      return owner.tree.root.id;
    },
    save_fid(fid, inode, flags, opened) {
      const desc = owner.tree.describeInode(inode);
      const openedFile = opened && desc.type === "file";
      saving.push({
        fid: fid >>> 0,
        ...desc,
        ...(openedFile
          ? {
              open: {
                read: (flags & 3) !== 1,
                write: (flags & 3) !== 0,
                append: !!(flags & 0o2000),
                ino: String(inode >>> 0),
              },
            }
          : {}),
        ...(desc.gone && openedFile ? { orphan: true } : {}),
      });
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
      inFrame = true;
      const n = Math.min(chunk.length - cursor, dst.length - offset);
      dst.set(chunk.subarray(cursor, cursor + n), offset);
      offset += n;
      cursor += n;
    }
    return true;
  }
  try {
    core = (await WebAssembly.instantiate(module, { fs })).exports;
    if (restoring) {
      attach(restoring.share);
      const state = restoring.saved;
      if (!Number.isInteger(state.msize) || !core.p9_resume(state.msize) || !Array.isArray(state.fids))
        throw fsError("EINVAL", "Invalid saved 9P session");
      for (const f of state.fids) {
        if (!Number.isInteger(f.fid) || f.fid < 0 || f.fid > 0xffffffff || typeof f.path !== "string")
          throw fsError("EINVAL", "Invalid saved 9P fid");
        let node = 0;
        if (!f.gone && !f.orphan) {
          try {
            const info = owner.tree.getattr(f.path);
            if (info.type === f.type && (!f.open || String(info.ino) === f.open.ino)) node = info.ino;
          } catch (e) {
            if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
          }
        }
        const flags = f.open ? (f.open.write ? (f.open.read ? 2 : 1) : 0) | (f.open.append ? 0o2000 : 0) : 0;
        if (!core.p9_restore_fid(f.fid, node, flags, Number(!!f.open)))
          throw fsError("EINVAL", "Duplicate or excess 9P fids");
      }
      restoring.ready.resolve();
    }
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
      inFrame = false;
    }
  } catch (error) {
    restoring?.ready.reject(error);
    throw error;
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
    if (exports.get(share.name) === share) exports.delete(share.name);
    if (mounts.get(share.path) === share) mounts.delete(share.path);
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
  function register(path, name, source, readOnly) {
    if (mounts.has(path) || exports.has(name)) throw fsError("EBUSY", "Mount already exists: " + path);
    const tree = source instanceof MemoryTree ? source : new MemoryTree(source);
    const share = {
      path,
      tree,
      readOnly,
      mounted: false,
      name,
      stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
      async unmount() {
        if (!share.mounted) return;
        share.unmounting = true;
        try {
          await run("umount", [path]);
          forget(share);
          share.stream?.close();
        } finally {
          share.unmounting = false;
        }
      },
    };
    exports.set(name, share);
    mounts.set(path, share);
    return share;
  }
  return {
    mounts,
    save() {
      if (!mounts.size) return;
      return {
        next,
        mounts: [...mounts.values()].map((m) => {
          if (!m.mounted || m.unmounting || !m.save)
            throw fsError("EBUSY", "9P mount is changing: " + m.path);
          return { path: m.path, readOnly: !!m.readOnly, export: m.save() };
        }),
      };
    },
    async restore(state, supplied, sockets) {
      next = state.next;
      if (!Number.isInteger(next) || next < 1) throw fsError("EINVAL", "Invalid next 9P export");
      for (const m of state.mounts) {
        const p = mountPath(m.path),
          spec = supplied.get(p);
        if (!spec || !!spec.readOnly !== !!m.readOnly)
          throw fsError("EINVAL", "Missing or incompatible host filesystem at " + p);
        const e = m.export,
          stream = sockets.get(e.conn.remotePort);
        if (!stream || stream.localPort !== e.conn.localPort)
          throw fsError("EINVAL", "Missing saved 9P stream");
        sockets.delete(e.conn.remotePort);
        const share = register(p, e.name, spec.source, !!m.readOnly);
        const ready = Promise.withResolvers();
        clients.add(stream);
        serve(stream, module, exports, forget, { share, saved: e, ready })
          .catch((error) => {
            if (!signal.aborted) console.warn("Restored 9P stream ended", error);
          })
          .finally(() => clients.delete(stream));
        await ready.promise;
        share.mounted = true;
        supplied.delete(p);
      }
    },
    async mount(path, source, { readOnly = false } = {}) {
      path = mountPath(path);
      signal.throwIfAborted();
      const share = register(path, "fs" + next++, source, readOnly);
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

export function mountSources(options) {
  const sources = new Map();
  for (const [path, spec] of Object.entries(options)) {
    const wrapped =
      spec?.fs &&
      typeof spec.fs === "object" &&
      Object.keys(spec).every((k) => k === "fs" || k === "readOnly");
    const p = mountPath(path);
    if (sources.has(p)) throw fsError("EINVAL", "Repeated mount point: " + p);
    sources.set(p, { source: wrapped ? spec.fs : spec, readOnly: !!(wrapped && spec.readOnly) });
  }
  return sources;
}
