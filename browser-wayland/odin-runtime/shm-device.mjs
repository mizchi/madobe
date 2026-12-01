// All memory access runs synchronously on the kernel worker. A guest detach or
// refresh therefore cannot free pages in the middle of a read or write.
const operations = { open: 1, create: 2, refresh: 3, check: 4, close: 5 };
const errors = {
  1: "EPERM",
  2: "ENOENT",
  5: "EIO",
  9: "EBADF",
  11: "EAGAIN",
  12: "ENOMEM",
  13: "EACCES",
  16: "EBUSY",
  17: "EEXIST",
  19: "ENODEV",
  20: "ENOTDIR",
  21: "EISDIR",
  22: "EINVAL",
  27: "EFBIG",
  28: "ENOSPC",
  30: "EROFS",
  36: "ENAMETOOLONG",
  40: "ELOOP",
  95: "EOPNOTSUPP",
};
function error(code, message) {
  return Object.assign(new Error(message), { code });
}
function range(size, offset, length) {
  if (
    ![offset, length].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    offset > size ||
    length > size - offset
  )
    throw error("EINVAL", "Range outside the shared-memory export");
}
function getRuns(record, offset, length, copy) {
  let lo = 0,
    hi = record.runOff.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (record.runOff[mid] <= offset) lo = mid;
    else hi = mid;
  }
  for (let remaining = length; remaining > 0; lo++) {
    const skip = offset - record.runOff[lo];
    const take = Math.min(remaining, record.runLen[lo] - skip);
    copy(record.runAddr[lo] + skip, length - remaining, take);
    offset += take;
    remaining -= take;
  }
}

export function sharedMemoryDevice(memory, core, nameBuffer, raise, announce) {
  const records = new Map(),
    pending = new Map(),
    queue = [];
  let nextTag = 1,
    collecting,
    probed = false;
  const encoder = new TextEncoder();
  function record(id) {
    const entry = records.get(id);
    if (!entry) throw error("ENOENT", "No shared-memory export " + id);
    return entry;
  }
  function submit(op, call) {
    if (!probed) throw error("ENODEV", "Linux has not registered kwshm");
    const name = encoder.encode(call.name ?? "");
    if (name.length > 255) throw error("ENAMETOOLONG", "kwshm names can contain at most 255 UTF-8 bytes");
    if (name.includes(0)) throw error("EINVAL", "kwshm name contains NUL");
    if (call.size !== undefined) range(Number.MAX_SAFE_INTEGER, 0, call.size);
    const tag = nextTag;
    nextTag = nextTag === 0xffffffff ? 1 : nextTag + 1;
    const request = {
      op: operations[op],
      tag,
      name,
      id: call.id ?? 0,
      size: call.size ?? 0,
      flags: op === "create" ? (call.mode ?? 0o600) & 0o777 : Number(call.force ?? false),
    };
    const deferred = Promise.withResolvers();
    const timeout = call.timeout ?? 10000;
    const timer =
      Number.isFinite(timeout) && timeout > 0
        ? setTimeout(() => {
            const i = queue.indexOf(request);
            if (i >= 0) {
              queue.splice(i, 1);
              pending.delete(tag);
            } else if (pending.has(tag)) pending.get(tag).expired = true;
            deferred.reject(error("ETIMEDOUT", "Timed out waiting for kwshm " + op));
          }, timeout)
        : undefined;
    pending.set(tag, { ...deferred, timer, op });
    queue.push(request);
    raise();
    return deferred.promise;
  }
  function readv(id, spans) {
    const r = record(id);
    let total = 0;
    for (const { offset, length } of spans) {
      range(r.info.size, offset, length);
      total += length;
    }
    const data = new Uint8Array(total);
    let position = 0;
    for (const { offset, length } of spans) {
      getRuns(r, offset, length, (ptr, start, n) =>
        data.set(memory.subarray(ptr, ptr + n), position + start),
      );
      position += length;
    }
    return data;
  }
  return {
    get busy() {
      return pending.size > 0;
    },
    transport: {
      shm_run(offset, address, length) {
        collecting.runOff.push(offset);
        collecting.runAddr.push(address);
        collecting.runLen.push(length);
      },
    },
    imports: {
      wasm_driver_shm_init(size) {
        probed = size === 280;
        return probed ? 0 : -22;
      },
      wasm_driver_shm_request(ptr, cap) {
        const request = queue.shift();
        if (!request) return 0;
        const { name, op, tag, id, size, flags } = request;
        nameBuffer().set(name);
        return core().shm_encode(BigInt(ptr), cap, op, tag, id, flags, BigInt(size), name.length);
      },
      wasm_driver_shm_attach(rawId, flags, generation, size, pages, count) {
        const id = rawId >>> 0;
        const info = {
          id,
          size: Number(size),
          pages: count >>> 0,
          generation: generation >>> 0,
          guest: !!(flags & 2),
          writable: !!(flags & 1),
        };
        collecting = { info, runOff: [], runAddr: [], runLen: [] };
        try {
          if (!core().shm_pages(BigInt(size), BigInt(pages), count))
            throw error("EINVAL", "Invalid kwshm page list");
          records.set(id, collecting);
        } finally {
          collecting = undefined;
        }
        announce({ info });
      },
      wasm_driver_shm_detach(id) {
        records.delete(id >>> 0);
        announce({ id: id >>> 0 });
      },
      wasm_driver_shm_reply(tag, result) {
        const waiter = pending.get(tag >>> 0);
        if (!waiter) return;
        pending.delete(tag >>> 0);
        clearTimeout(waiter.timer);
        if (waiter.expired && result >= 0 && (waiter.op === "open" || waiter.op === "create")) {
          submit("close", { id: result }).catch(() => {});
        } else if (result < 0)
          waiter.reject(error(errors[-result] ?? "EIO", "kwshm " + waiter.op + " returned " + result));
        else waiter.resolve(result);
      },
    },
    async call(c) {
      switch (c.op) {
        case "open":
        case "create":
          return record(await submit(c.op, c)).info;
        case "openId":
          return record(c.id).info;
        case "refresh":
          await submit("refresh", c);
          return record(c.id).info;
        case "check":
          return (await submit("check", c)) === 1;
        case "close":
          if (records.has(c.id)) await submit("close", c);
          return;
        case "readv":
          return readv(c.id, c.spans);
        case "write": {
          const r = record(c.id);
          if (!r.info.writable) throw error("EACCES", "This kwshm export is read-only");
          range(r.info.size, c.offset, c.data.length);
          getRuns(r, c.offset, c.data.length, (ptr, i, n) => memory.set(c.data.subarray(i, i + n), ptr));
          return;
        }
        default:
          throw error("EINVAL", "Unknown kwshm operation");
      }
    },
    save() {
      return probed ? { exports: [...records.values()], nextTag } : null;
    },
    restore(saved) {
      probed = true;
      if (!Number.isSafeInteger(saved.nextTag) || saved.nextTag < 1 || saved.nextTag > 0xffffffff)
        throw error("EINVAL", "Invalid kwshm snapshot tag");
      nextTag = saved.nextTag;
      for (const r of saved.exports) {
        const { id, size, pages } = r.info;
        if (
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          records.has(id) ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > memory.length ||
          pages !== Math.ceil(size / 4096) ||
          r.runAddr.length !== r.runLen.length ||
          r.runOff.length !== r.runLen.length
        )
          throw error("EINVAL", "Invalid kwshm snapshot export");
        let offset = 0;
        for (let i = 0; i < r.runOff.length; i++) {
          const p = r.runAddr[i],
            n = r.runLen[i];
          if (r.runOff[i] !== offset || p % 4096 !== 0 || n % 4096 !== 0 || n <= 0)
            throw error("EINVAL", "Invalid kwshm snapshot run");
          range(memory.length, p, n);
          offset += n;
        }
        if (offset !== pages * 4096) throw error("EINVAL", "Invalid kwshm snapshot length");
        records.set(id, r);
      }
    },
  };
}
