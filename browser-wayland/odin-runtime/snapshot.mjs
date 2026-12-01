// The upstream KWSNAP1 file stores a JSON header and nonzero 64 KiB Wasm pages.
const magic = new TextEncoder().encode("KWSNAP1\n");
const pageSize = 65536;
const maxMemory = 2047 * 1048576;

function wholePages(length) {
  return Number.isSafeInteger(length) && length > 0 && length <= maxMemory && length % pageSize === 0;
}

export function encodeSnapshot(snapshot) {
  const { memory, input, ...state } = snapshot;
  if (!(memory instanceof Uint8Array) || !wholePages(memory.length) || !(input instanceof Uint8Array))
    throw new TypeError("Invalid snapshot buffers");
  const chunks = [];
  for (let start = 0; start < memory.length; start += pageSize) {
    const page = memory.subarray(start, start + pageSize);
    const words =
      page.byteOffset % 4 === 0 ? new Uint32Array(page.buffer, page.byteOffset, pageSize / 4) : page;
    for (let i = 0; i < words.length; i++) {
      if (words[i]) {
        chunks.push(start / pageSize);
        break;
      }
    }
  }
  const header = new TextEncoder().encode(
    JSON.stringify({
      ...state,
      memoryBytes: memory.length,
      inputBytes: input.length,
      chunks: chunks.length,
    }),
  );
  const out = new Uint8Array(
    magic.length + 4 + header.length + input.length + chunks.length * (4 + pageSize),
  );
  const view = new DataView(out.buffer);
  out.set(magic);
  view.setUint32(magic.length, header.length, true);
  let pos = magic.length + 4;
  out.set(header, pos);
  pos += header.length;
  out.set(input, pos);
  pos += input.length;
  for (const chunk of chunks) {
    view.setUint32(pos, chunk, true);
    out.set(memory.subarray(chunk * pageSize, (chunk + 1) * pageSize), pos + 4);
    pos += 4 + pageSize;
  }
  return out;
}

// Validate all offsets before allocating a guest's declared RAM. The Worker
// can then expand directly into the newly instantiated kernel's linear memory.
export function inspectSnapshot(bytes) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length < magic.length + 4 ||
    !magic.every((b, i) => bytes[i] === b)
  )
    throw new Error("Invalid KWSNAP1 snapshot");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = magic.length + 4;
  const headerEnd = start + view.getUint32(magic.length, true);
  if (headerEnd > bytes.length) throw new Error("Truncated snapshot header");
  const { memoryBytes, inputBytes, chunks, ...state } = JSON.parse(
    new TextDecoder().decode(bytes.subarray(start, headerEnd)),
  );
  const dataStart = headerEnd + inputBytes;
  if (
    state.version !== 1 ||
    !wholePages(memoryBytes) ||
    !Number.isSafeInteger(inputBytes) ||
    inputBytes < 0 ||
    !Number.isSafeInteger(chunks) ||
    chunks < 0 ||
    chunks > memoryBytes / pageSize ||
    bytes.length !== dataStart + chunks * (4 + pageSize)
  )
    throw new Error("Invalid snapshot dimensions");
  const seen = new Set();
  for (let pos = dataStart; pos < bytes.length; pos += 4 + pageSize) {
    const chunk = view.getUint32(pos, true);
    if (chunk >= memoryBytes / pageSize || seen.has(chunk)) throw new Error("Invalid snapshot page index");
    seen.add(chunk);
  }
  return {
    memoryBytes,
    state: { ...state, input: bytes.subarray(headerEnd, dataStart) },
    copyMemory(destination, initializedBytes = destination.length) {
      if (destination.length !== memoryBytes) throw new Error("Snapshot memory size mismatch");
      destination.fill(0, 0, initializedBytes);
      for (let pos = dataStart; pos < bytes.length; pos += 4 + pageSize) {
        destination.set(bytes.subarray(pos + 4, pos + 4 + pageSize), view.getUint32(pos, true) * pageSize);
      }
    },
  };
}
export function decodeSnapshot(bytes) {
  const { state, memoryBytes, copyMemory } = inspectSnapshot(bytes);
  const memory = new Uint8Array(memoryBytes);
  copyMemory(memory, 0);
  return { ...state, input: state.input.slice(), memory };
}
