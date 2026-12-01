// Inodes outlive an unlink while a Linux fid holds them. Mounts of the same
// tree (including read-only mounts) observe each other's data and attributes.
const encoder = new TextEncoder(),
  decoder = new TextDecoder("utf-8", { fatal: true });
const errors = {
  EPERM: 1,
  ENOENT: 2,
  EIO: 5,
  EBADF: 9,
  EACCES: 13,
  EBUSY: 16,
  EEXIST: 17,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  EFBIG: 27,
  ENOSPC: 28,
  EROFS: 30,
  ENAMETOOLONG: 36,
  ENOTEMPTY: 39,
  EILSEQ: 84,
  ESTALE: 116,
};
export function fsError(code, message = code) {
  return Object.assign(new Error(message), { code });
}
const now = () => Math.floor(Date.now() / 1000);
function checkName(name) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    throw fsError("EINVAL", "Invalid file name");
  if (encoder.encode(name).length > 255) throw fsError("ENAMETOOLONG");
  return name;
}
export class MemoryTree {
  #nodes = new Map();
  #next = 0;
  #used = 0;
  constructor(source = {}, { maxBytes = 1024 ** 3 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 0x7fffffff)
      throw fsError("EINVAL", "Invalid filesystem size");
    this.maxBytes = maxBytes;
    this.root = this.#add(null, "", 0o40755, 0);
    this.#populate(this.root, source);
  }
  #populate(dir, source) {
    for (const [name, value] of Object.entries(source)) {
      checkName(name);
      if (typeof value === "string" || value instanceof Uint8Array) {
        const data = typeof value === "string" ? encoder.encode(value) : value;
        this.#write(this.#add(dir, name, 0o100644, 0), 0, data);
      } else if (value && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        this.#populate(this.#add(dir, name, 0o40755, 0), value);
      } else throw fsError("EINVAL", "Unsupported file in tree: " + name);
    }
  }
  #add(parent, name, mode, gid) {
    if (parent?.children.has(name)) throw fsError("EEXIST", name);
    if (this.#next === 0x7fffffff) throw fsError("ENOSPC");
    const id = ++this.#next,
      t = now();
    const node = {
      id,
      parent,
      name,
      mode,
      gid,
      uid: 0,
      refs: 0,
      linked: true,
      atime: t,
      mtime: t,
      ctime: t,
      version: 0,
      size: 0,
      ...(mode >> 12 === 4 ? { children: new Map() } : { data: new Uint8Array(0) }),
    };
    this.#nodes.set(id, node);
    if (parent) {
      parent.children.set(name, node);
      this.#changed(parent);
    }
    return node;
  }
  #changed(node) {
    node.version++;
    node.mtime = node.ctime = now();
    node.list = undefined;
  }
  #resolve(path) {
    let n = this.root;
    for (const part of path.split("/").filter(Boolean)) n = this.#child(n, part);
    return n;
  }
  #child(node, name) {
    if (!node.children) throw fsError("ENOTDIR");
    if (name === ".") return node;
    if (name === "..") return node.parent ?? node;
    const found = node.children.get(checkName(name));
    if (!found) throw fsError("ENOENT", name);
    return found;
  }
  #resize(node, size) {
    if (node.children) throw fsError("EISDIR");
    if (!Number.isSafeInteger(size) || size < 0 || size > this.maxBytes) throw fsError("EFBIG");
    const delta = size - node.size;
    if (delta > this.maxBytes - this.#used) throw fsError("ENOSPC");
    if (size > node.data.length) {
      const buffer = new Uint8Array(Math.min(this.maxBytes, Math.max(size, node.data.length * 2)));
      buffer.set(node.data.subarray(0, node.size));
      node.data = buffer;
    } else if (size < node.size) {
      if (size * 4 < node.data.length) node.data = node.data.slice(0, size);
      else node.data.fill(0, size, node.size);
    }
    node.size = size;
    this.#used += delta;
  }
  #write(node, offset, data) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw fsError("EINVAL");
    if (data.length) {
      this.#resize(node, Math.max(node.size, offset + data.length));
      node.data.set(data, offset);
      this.#changed(node);
    }
    return data.length;
  }
  #collect(node) {
    if (!node.linked && !node.refs) {
      this.#used -= node.size;
      this.#nodes.delete(node.id);
    }
  }
  #unlink(node) {
    node.parent.children.delete(node.name);
    this.#changed(node.parent);
    node.linked = false;
    node.ctime = now();
    this.#collect(node);
  }
  // Browser callers can inspect guest changes or add files to a mounted tree.
  readFile(path) {
    const n = this.#resolve(path);
    if (n.children) throw fsError("EISDIR");
    return n.data.slice(0, n.size);
  }
  writeFile(path, value) {
    const parts = path.split("/").filter(Boolean);
    const name = checkName(parts.pop() ?? "");
    const dir = this.#resolve(parts.join("/"));
    if (!dir.children) throw fsError("ENOTDIR");
    const bytes = typeof value === "string" ? encoder.encode(value) : value;
    if (!(bytes instanceof Uint8Array)) throw fsError("EINVAL", "Expected file bytes");
    const existing = dir.children.get(name);
    if (bytes.length > this.maxBytes - this.#used + (existing?.size ?? 0)) throw fsError("ENOSPC");
    const node = existing ?? this.#add(dir, name, 0o100644, 0);
    this.#resize(node, bytes.length);
    node.data.set(bytes);
    this.#changed(node);
  }
  list(path = "/") {
    const n = this.#resolve(path);
    if (!n.children) throw fsError("ENOTDIR");
    return [...n.children.keys()];
  }
  // JS owns storage. The Odin server validates the wire protocol and fids.
  operations(getMemory, readOnly, counters) {
    const n = (id) => {
      const node = this.#nodes.get(id);
      if (!node) throw fsError("ESTALE");
      return node;
    };
    const bytes = (ptr, len) => new Uint8Array(getMemory(), ptr, len);
    const name = (ptr, len) => {
      try {
        return decoder.decode(bytes(ptr, len));
      } catch {
        throw fsError("EILSEQ");
      }
    };
    const writable = () => {
      if (readOnly) throw fsError("EROFS");
    };
    const dir = (id) => {
      const node = n(id);
      if (!node.children) throw fsError("ENOTDIR");
      return node;
    };
    const methods = {
      lookup: (id, p, l) => this.#child(n(id), name(p, l)).id,
      create: (id, p, l, mode, gid) => {
        writable();
        return this.#add(dir(id), checkName(name(p, l)), mode, gid).id;
      },
      open_file: (id, flags) => {
        const node = n(id);
        if ((flags & 3) === 3) throw fsError("EINVAL");
        if ((flags & 3) !== 0 || flags & 0o1000) {
          writable();
          if (node.children) throw fsError("EISDIR");
          if (flags & 0o1000) {
            this.#resize(node, 0);
            this.#changed(node);
          }
        }
        return 0;
      },
      read_file: (id, off, p, len) => {
        const node = n(id);
        if (node.children) throw fsError("EISDIR");
        const pos = Number(off);
        const count = Math.max(0, Math.min(len, node.size - pos));
        if (count) bytes(p, count).set(node.data.subarray(pos, pos + count));
        node.atime = now();
        counters.bytesRead += count;
        return count;
      },
      write_file: (id, off, p, len, append) => {
        writable();
        const node = n(id);
        if (node.children) throw fsError("EISDIR");
        const count = this.#write(node, append ? node.size : Number(off), bytes(p, len));
        counters.bytesWritten += count;
        return count;
      },
      stat: (id, p) => {
        const node = n(id),
          v = new DataView(getMemory());
        [node.size, node.atime, node.mtime, node.ctime].forEach((x, i) =>
          v.setBigUint64(p + 8 * i, BigInt(x), true),
        );
        const links = node.children
          ? 2 + [...node.children.values()].filter((v) => v.children).length
          : Number(node.linked);
        [node.mode, node.uid, node.gid, links, node.version].forEach((x, i) =>
          v.setUint32(p + 32 + 4 * i, x, true),
        );
        return 0;
      },
      set_attr: (id, valid, mode, uid, gid, size, atime, mtime) => {
        writable();
        const node = n(id),
          t = now();
        if (valid & 8) this.#resize(node, Number(size));
        if (valid & 1) node.mode = (node.mode & 0o170000) | (mode & 0o7777);
        if (valid & 2) node.uid = uid;
        if (valid & 4) node.gid = gid;
        if (valid & 16) node.atime = valid & 128 ? Number(atime) : t;
        if (valid & 32) node.mtime = valid & 256 ? Number(mtime) : t;
        node.ctime = t;
        node.version++;
        return 0;
      },
      entry: (id, index, p, np) => {
        const node = dir(id);
        node.list ??= [[".", node], ["..", node.parent ?? node], ...node.children];
        const item = node.list[index];
        if (!item) return 0;
        const encoded = encoder.encode(item[0]);
        new DataView(getMemory()).setUint32(np, encoded.length, true);
        bytes(p, encoded.length).set(encoded);
        return item[1].id;
      },
      rename_at: (id, p, l, did, dp, dl) => {
        writable();
        const from = dir(id),
          to = dir(did),
          old = checkName(name(p, l)),
          dest = checkName(name(dp, dl));
        const node = this.#child(from, old),
          existing = to.children.get(dest);
        if (node === existing) return 0;
        for (let a = to; a; a = a.parent)
          if (a === node) throw fsError("EINVAL", "Directory is its own ancestor");
        if (existing) {
          if (!!existing.children !== !!node.children)
            throw fsError(existing.children ? "EISDIR" : "ENOTDIR");
          if (existing.children?.size) throw fsError("ENOTEMPTY");
          this.#unlink(existing);
        }
        from.children.delete(old);
        to.children.set(dest, node);
        this.#changed(from);
        this.#changed(to);
        node.name = dest;
        node.parent = to;
        node.list = undefined;
        node.ctime = now();
        return 0;
      },
      unlink_at: (id, p, l, flags) => {
        writable();
        const node = this.#child(dir(id), checkName(name(p, l)));
        if (!!(flags & 0x200) !== !!node.children) throw fsError(node.children ? "EISDIR" : "ENOTDIR");
        if (node.children?.size) throw fsError("ENOTEMPTY");
        this.#unlink(node);
        return 0;
      },
      retain: (id, delta) => {
        const node = n(id);
        node.refs += delta;
        this.#collect(node);
      },
      fs_stat: (field) =>
        BigInt(
          [
            Math.floor(this.maxBytes / 4096),
            Math.floor((this.maxBytes - this.#used) / 4096),
            Math.floor((this.maxBytes - this.#used) / 4096),
            0x7fffffff,
            0x7fffffff - this.#next,
            1,
          ][field],
        ),
    };
    return Object.fromEntries(
      Object.entries(methods).map(([key, fn]) => [
        key,
        (...args) => {
          try {
            return fn(...args);
          } catch (e) {
            if (!(e.code in errors)) throw e;
            return -errors[e.code];
          }
        },
      ]),
    );
  }
}
