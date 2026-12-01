// Asynchronous worker-mode handles. The kernel worker alone owns Linux memory.
export function sharedMemoryClient(call, signal) {
  const handles = new Map();
  const stats = { reads: 0, bytesRead: 0, writes: 0, bytesWritten: 0 };
  function finish(handle, reason) {
    if (handle.reason) return;
    handle.reason = reason;
    const members = handles.get(handle.info.id);
    members?.delete(handle);
    if (!members?.size) handles.delete(handle.info.id);
    handle.end(reason);
  }
  signal.addEventListener(
    "abort",
    () => {
      for (const members of handles.values()) for (const handle of members) finish(handle, "exit");
    },
    { once: true },
  );
  async function open(request) {
    const info = await call(request);
    signal.throwIfAborted();
    const closed = Promise.withResolvers();
    const handle = { info, end: closed.resolve, reason: null, closing: false };
    if (!handles.has(info.id)) handles.set(info.id, new Set());
    handles.get(info.id).add(handle);
    function live(op, options = {}) {
      if (handle.reason) throw Object.assign(new Error("The kwshm handle has closed"), { code: "EBADF" });
      return call({ op, id: info.id, ...options });
    }
    async function readv(spans) {
      const bytes = await live("readv", { spans });
      stats.reads++;
      stats.bytesRead += bytes.length;
      return bytes;
    }
    return {
      id: info.id,
      name: request.name,
      origin: info.guest ? "guest" : "host",
      inPlace: false,
      closed: closed.promise,
      get size() {
        return handle.info.size;
      },
      get pages() {
        return handle.info.pages;
      },
      get generation() {
        return handle.info.generation;
      },
      get writable() {
        return handle.info.writable;
      },
      read: (offset = 0, length = handle.info.size - offset) => readv([{ offset, length }]),
      readv,
      async write(offset, data) {
        if (!(data instanceof Uint8Array)) throw new TypeError("kwshm writes need a Uint8Array");
        await live("write", { offset, data });
        stats.writes++;
        stats.bytesWritten += data.length;
      },
      async refresh(options) {
        const previous = handle.info.generation;
        handle.info = await live("refresh", options);
        return handle.info.generation !== previous;
      },
      isStale: (options) => live("check", options),
      async close() {
        if (handle.reason) return;
        if (!info.guest) {
          handle.closing = true;
          try {
            await live("close");
          } finally {
            handle.closing = false;
          }
        }
        finish(handle, "closed");
      },
    };
  }
  return {
    api: {
      inPlace: false,
      stats,
      open: (name, options) => open({ op: "open", name, ...options }),
      create: (name, size, options) => open({ op: "create", name, size, ...options }),
      openId: (id) => open({ op: "openId", id }),
    },
    announce({ id, info }) {
      for (const handle of handles.get(info?.id ?? id) ?? []) {
        if (info) handle.info = info;
        else finish(handle, handle.closing ? "closed" : "released");
      }
    },
  };
}
