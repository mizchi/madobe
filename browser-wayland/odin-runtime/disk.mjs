// Browser storage for Odin's kwblk device. This is the same IndexedDB v1 disk
// format as the upstream SDK, so the two hosts can mount the same ext4 volume.
const BLOCK = 4096;
const READ = 0,
  WRITE = 1,
  FLUSH = 2;
const request = (operation) =>
  new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });

async function transaction(db, writable, action) {
  const tx = writable
    ? db.transaction(["blocks", "meta"], "readwrite", { durability: "strict" })
    : db.transaction(["blocks", "meta"], "readonly");
  const committed = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("Disk transaction aborted"));
  });
  // Observe an abort even if action() also rejects.
  committed.catch(() => {});
  try {
    const result = await action(tx.objectStore("blocks"), tx.objectStore("meta"));
    await committed;
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* The transaction already completed. */
    }
    throw error;
  }
}

async function sparseImage(template) {
  const stream = new Blob([template]).stream().pipeThrough(new DecompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (bytes.length < 24 || new TextDecoder().decode(bytes.subarray(0, 8)) !== "KWSPARS1")
    throw new Error("Invalid sparse disk template");
  const size = Number(view.getBigUint64(8, true));
  const count = view.getUint32(20, true);
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > BLOCK * 2 ** 32 ||
    size % BLOCK ||
    view.getUint32(16, true) !== BLOCK ||
    bytes.length !== 24 + (8 + BLOCK) * count
  )
    throw new Error("Invalid sparse disk dimensions");
  const seed = new Map();
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const index = Number(view.getBigUint64(24 + i * 8, true));
    if (index <= previous || index >= size / BLOCK) throw new Error("Invalid sparse disk block");
    const offset = 24 + count * 8 + i * BLOCK;
    seed.set(index, bytes.subarray(offset, offset + BLOCK));
    previous = index;
  }
  return { size, seed };
}

function openStore(id, existing) {
  const open = indexedDB.open("kwdisk:" + id, 1);
  open.onupgradeneeded = () => {
    if (existing) open.transaction.abort();
    else {
      open.result.createObjectStore("blocks");
      open.result.createObjectStore("meta");
    }
  };
  return request(open);
}

function seedVolume(blocks, meta, seed, identity) {
  blocks.clear();
  meta.clear();
  for (const [key, bytes] of seed) blocks.put(bytes, key);
  const uid = crypto.randomUUID();
  meta.put(identity, "identity");
  meta.put(uid, "uid");
  meta.put(true, "initialized");
  meta.put(0, "gen");
  return uid;
}

// The caller holds the same named volume lock as a running guest.
export async function offlineVolume(spec, action, file) {
  const id = spec.name + "-" + spec.version;
  const template = await sparseImage(spec.template);
  const size = template.size;
  const image = action === "import" ? await sparseImage(file) : template;
  if (image.size !== size) throw new Error("ディスクの容量が一致しません");
  const identity = id + " size=" + size + " bs=" + BLOCK;
  const db = await openStore(id, action === "export");
  try {
    if (action === "import" || action === "reset") {
      await transaction(db, true, async (blocks, meta) => {
        const stored = await request(meta.get("identity"));
        if (stored !== undefined && stored !== identity) throw new Error("ディスクの形式が異なります");
        seedVolume(blocks, meta, image.seed, identity);
      });
      return;
    }
    if (action !== "export") throw new Error("Unknown volume action");
    const archive = await transaction(db, false, async (blocks, meta) => {
      if (await request(meta.get("identity")) !== identity) throw new Error("初期化済みのディスクを選択してください");
      const [keys, data] = await Promise.all([request(blocks.getAllKeys()), request(blocks.getAll())]);
      const header = new Uint8Array(24 + keys.length * 8);
      header.set(new TextEncoder().encode("KWSPARS1"));
      const view = new DataView(header.buffer);
      view.setBigUint64(8, BigInt(size), true);
      view.setUint32(16, BLOCK, true);
      view.setUint32(20, keys.length, true);
      keys.forEach((key, i) => {
        if (!Number.isSafeInteger(key) || key < 0 || key >= size / BLOCK) throw new Error("Invalid disk key");
        view.setBigUint64(24 + i * 8, BigInt(key), true);
        if (data[i]?.byteLength === 0) data[i] = new Uint8Array(BLOCK);
        if (data[i]?.byteLength !== BLOCK) throw new Error("Invalid disk block");
      });
      return new Blob([header, ...data]);
    });
    return await new Response(archive.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  } finally {
    db.close();
  }
}

export async function openDisk(spec, memory, complete, expected) {
  if (spec.kind !== "data" || spec.backend !== "idb" || !spec.name || spec.mode === "snapshot")
    throw new Error("The Odin host needs a named IndexedDB data disk");
  const { size, seed } = await sparseImage(spec.template);
  if (spec.size !== undefined && spec.size !== size) throw new RangeError("Disk resizing is unsupported");
  const id = spec.name + "-" + (spec.version ?? "v1");
  const identity = id + " size=" + size + " bs=" + BLOCK;
  const db = await openStore(id, Boolean(expected));
  db.onversionchange = () => db.close();
  let generation;
  let uid;
  try {
    generation = await transaction(db, true, async (blocks, meta) => {
      const [saved, initialized, reset, gen, savedUid] = await Promise.all(
        ["identity", "initialized", "reset", "gen", "uid"].map((key) => request(meta.get(key))),
      );
      if (reset || (saved !== undefined && saved !== identity))
        throw new Error("Stored data disk has another format or a pending reset");
      if (
        expected &&
        (!initialized ||
          expected.identity !== "store kwdisk:" + id + " " + identity + " uid=" + savedUid ||
          expected.gen !== (gen ?? 0) ||
          expected.stamp)
      )
        throw new Error("Snapshot disk identity or generation has changed");
      if (initialized) {
        if (saved !== identity) throw new Error("Missing data disk identity");
        uid = savedUid ?? crypto.randomUUID();
        if (!savedUid) meta.put(uid, "uid");
        return gen ?? 0;
      }
      if (await request(blocks.count())) throw new Error("Uninitialized data disk contains blocks");
      uid = seedVolume(blocks, meta, seed, identity);
      return 0;
    });
  } catch (error) {
    db.close();
    throw error;
  }

  let issuedGeneration = generation;
  const pending = new Map();
  function pageBuffer(stored) {
    if (!stored || stored.byteLength === 0) return new Uint8Array(BLOCK);
    if (!(stored instanceof Uint8Array) || stored.length !== BLOCK)
      throw new Error("Invalid saved disk block");
    return stored;
  }
  async function transfer(op) {
    const writing = op.kind !== READ && op.kind !== FLUSH;
    const ticket = writing ? ++issuedGeneration : generation;
    await transaction(db, writing, async (blocks, meta) => {
      if (op.kind === FLUSH) {
        // Earlier strict write transactions on this store finish before this read.
        await request(meta.get("gen"));
        return;
      }
      if (writing) meta.put(ticket, "gen");
      if (op.kind !== READ && op.kind !== WRITE) {
        // Discards can span the whole logical image. Delete complete blocks
        // with one range, then zero the partial blocks at either end.
        const end = op.offset + op.length;
        const firstFull = Math.ceil(op.offset / BLOCK);
        const lastFull = Math.floor(end / BLOCK);
        if (lastFull > firstFull) blocks.delete(IDBKeyRange.bound(firstFull, lastFull - 1));
        if (!op.length) return;
        const edges = new Set([Math.floor(op.offset / BLOCK), Math.floor((end - 1) / BLOCK)]);
        await Promise.all(
          [...edges].map(async (index) => {
            if (index >= firstFull && index < lastFull) return;
            const data = pageBuffer(await request(blocks.get(index)));
            data.fill(0, Math.max(op.offset - index * BLOCK, 0), Math.min(end - index * BLOCK, BLOCK));
            if (data.some((byte) => byte !== 0)) blocks.put(data, index);
            else blocks.delete(index);
          }),
        );
        return;
      }
      await Promise.all(
        [...op.blocks].map(async ([index, parts]) => {
          const data = pageBuffer(await request(blocks.get(index)));
          for (const { offset, ptr, length, source } of parts) {
            if (writing) data.set(source, offset);
            else memory.set(data.subarray(offset, offset + length), ptr);
          }
          if (writing) {
            if (data.some((byte) => byte !== 0)) blocks.put(data, index);
            else blocks.delete(index);
          }
        }),
      );
    });
    if (writing) generation = Math.max(generation, ticket);
  }
  return {
    size,
    close: () => db.close(),
    snapshotState() {
      const name = "kwdisk:" + id;
      return { name, identity: "store " + name + " " + identity + " uid=" + uid, gen: generation };
    },
    imports: {
      disk_begin(req, kind, offset, length) {
        pending.set(req, { kind, offset: Number(offset), length: Number(length), blocks: new Map() });
      },
      disk_piece(req, block, offset, ptr, length) {
        const op = pending.get(req);
        if (!op.blocks.has(block)) op.blocks.set(block, []);
        op.blocks
          .get(block)
          .push({ offset, ptr, length, source: op.kind === WRITE ? memory.slice(ptr, ptr + length) : null });
      },
      disk_submit(req) {
        const op = pending.get(req);
        pending.delete(req);
        transfer(op).then(
          () => complete(req, 0),
          (error) => {
            console.error("Odin disk I/O failed", error);
            complete(req, -5);
          },
        );
      },
    },
  };
}
