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
  #rename(from, old, to, dest) {
    const node = this.#child(from, old),
      existing = to.children.get(dest);
    if (node === existing) return;
    for (let ancestor = to; ancestor; ancestor = ancestor.parent)
      if (ancestor === node) throw fsError("EINVAL", "Directory is its own ancestor");
    if (existing) {
      if (!!existing.children !== !!node.children) throw fsError(existing.children ? "EISDIR" : "ENOTDIR");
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
  }
  #parent(path) {
    const parts = path.split("/").filter(Boolean),
      name = checkName(parts.pop() ?? "");
    const parent = this.#resolve(parts.join("/"));
    if (!parent.children) throw fsError("ENOTDIR");
    return { parent, name };
  }
  #attributes(node) {
    return {
      type: node.children ? "dir" : "file",
      mode: node.mode & 0o7777,
      size: node.size,
      uid: node.uid,
      gid: node.gid,
      nlink: node.children
        ? 2 + [...node.children.values()].filter((n) => n.children).length
        : Number(node.linked),
      ino: node.id,
      version: node.version,
      atimeMs: node.atime * 1000,
      mtimeMs: node.mtime * 1000,
      ctimeMs: node.ctime * 1000,
    };
  }
  #set(node, attr) {
    if (attr.size !== undefined) this.#resize(node, attr.size);
    if (attr.mode !== undefined) node.mode = (node.mode & 0o170000) | (attr.mode & 0o7777);
    if (attr.uid !== undefined) node.uid = attr.uid;
    if (attr.gid !== undefined) node.gid = attr.gid;
    if (attr.atimeMs !== undefined) node.atime = Math.floor(attr.atimeMs / 1000);
    if (attr.mtimeMs !== undefined) node.mtime = Math.floor(attr.mtimeMs / 1000);
    node.ctime = now();
    node.version++;
  }
  // The public methods implement the upstream Fs contract as well. The same
  // storage object can therefore be handed to a new host after a snapshot.
  getattr(path) {
    return this.#attributes(this.#resolve(path));
  }
  readdir(path) {
    const node = this.#resolve(path);
    if (!node.children) throw fsError("ENOTDIR");
    return [...node.children].map(([name, n]) => ({ name, type: n.children ? "dir" : "file", ino: n.id }));
  }
  open(path, flags) {
    const node = this.#resolve(path);
    if (node.children) throw fsError("EISDIR");
    if (flags.truncate) {
      this.#resize(node, 0);
      this.#changed(node);
    }
    node.refs++;
    let closed = false;
    const live = () => {
      if (closed) throw fsError("EBADF");
    };
    return {
      read: (o, n) => {
        live();
        if (!flags.read) throw fsError("EBADF");
        node.atime = now();
        return node.data.slice(o, Math.min(node.size, o + n));
      },
      write: (o, data) => {
        live();
        if (!flags.write) throw fsError("EBADF");
        return this.#write(node, flags.append ? node.size : o, data);
      },
      getattr: () => {
        live();
        return this.#attributes(node);
      },
      setattr: (a) => {
        live();
        this.#set(node, a);
      },
      close: () => {
        if (!closed) {
          closed = true;
          node.refs--;
          this.#collect(node);
        }
      },
    };
  }
  create(path, mode) {
    const { parent, name } = this.#parent(path);
    this.#add(parent, name, 0o100000 | (mode & 0o7777), 0);
    return this.open(path, { read: true, write: true });
  }
  mkdir(path, mode) {
    const { parent, name } = this.#parent(path);
    this.#add(parent, name, 0o40000 | (mode & 0o7777), 0);
  }
  remove(path, dir) {
    const { parent, name } = this.#parent(path),
      node = this.#child(parent, name);
    if (!!node.children !== dir) throw fsError(node.children ? "EISDIR" : "ENOTDIR");
    if (node.children?.size) throw fsError("ENOTEMPTY");
    this.#unlink(node);
  }
  rename(from, to) {
    const a = this.#parent(from),
      b = this.#parent(to);
    this.#rename(a.parent, a.name, b.parent, b.name);
  }
  setattr(path, attr) {
    this.#set(this.#resolve(path), attr);
  }
  describeInode(id) {
    const n = this.#nodes.get(id);
    if (!n) return { path: "/", type: "file", gone: true };
    const parts = [];
    let linked = true;
    for (let cur = n; cur.parent; cur = cur.parent) {
      parts.push(cur.name);
      linked &&= cur.linked;
    }
    return {
      path: "/" + parts.reverse().join("/"),
      type: n.children ? "dir" : "file",
      ...(!linked ? { gone: true } : {}),
    };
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
        [node.mode, node.uid, node.gid, this.#attributes(node).nlink, node.version].forEach((x, i) =>
          v.setUint32(p + 32 + 4 * i, x, true),
        );
        return 0;
      },
      set_attr: (id, valid, mode, uid, gid, size, atime, mtime) => {
        writable();
        const node = n(id),
          t = now();
        this.#set(node, {
          ...(valid & 8 ? { size: Number(size) } : {}),
          ...(valid & 1 ? { mode } : {}),
          ...(valid & 2 ? { uid } : {}),
          ...(valid & 4 ? { gid } : {}),
          ...(valid & 16 ? { atimeMs: 1000 * (valid & 128 ? Number(atime) : t) } : {}),
          ...(valid & 32 ? { mtimeMs: 1000 * (valid & 256 ? Number(mtime) : t) } : {}),
        });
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
        this.#rename(dir(id), checkName(name(p, l)), dir(did), checkName(name(dp, dl)));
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
