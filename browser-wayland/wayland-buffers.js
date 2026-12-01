// The relay sends a kwshm id for each buffer and offsets for its damaged rows.
// Keep reads for one commit in one worker round trip when the host supports it.
export function waylandBuffers(shm, status) {
  let reads = 0,
    bytes = 0;
  const record = (n) => {
    status.dataset.bufferReads = String(++reads);
    status.dataset.bufferBytes = String((bytes += n));
  };
  return {
    async open(handle) {
      if (handle.kind !== "kwshm") throw new Error("Unsupported Wayland buffer " + handle.kind);
      const file = await shm.openId(handle.id);
      if (file.size < handle.size) {
        await file.close();
        throw new Error("Wayland buffer is larger than its Linux export");
      }
      return file;
    },
    async read(file, offset, dst) {
      dst.set(await file.read(offset, dst.length));
      record(dst.length);
    },
    async readv(file, spans) {
      if (file.readv) {
        const bytes = await file.readv(spans.map(({ offset, dst }) => ({ offset, length: dst.length })));
        let pos = 0;
        for (const { dst } of spans) {
          dst.set(bytes.subarray(pos, pos + dst.length));
          pos += dst.length;
        }
        record(bytes.length);
      } else {
        const parts = await Promise.all(spans.map(({ offset, dst }) => file.read(offset, dst.length)));
        for (const [i, part] of parts.entries()) spans[i].dst.set(part);
        record(parts.reduce((total, p) => total + p.length, 0));
      }
    },
    close(file) {
      file.close().catch(() => {});
    },
  };
}
