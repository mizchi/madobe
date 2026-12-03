// One framed command per connection. This listener exists only in an embedded
// terminal VM and only accepts its fixed set of guest commands.
const maxCommand = 8192;
const maxReply = 2 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

async function receive(reader) {
  const request = new Uint8Array(4 + maxCommand);
  let cursor = 0, size;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Incomplete request");
    if (value.length > request.length - cursor) throw new Error("Request too large");
    request.set(value, cursor);
    cursor += value.length;
    if (size === undefined && cursor >= 4) {
      size = new DataView(request.buffer).getUint32(0, true);
      if (size < 2 || size > maxCommand) throw new Error("Invalid request length");
    }
    if (size === undefined || cursor < size + 4) continue;
    if (cursor !== size + 4 || request[cursor - 1] !== 0) throw new Error("Invalid request");
    return decoder.decode(request.subarray(4, cursor - 1)).split("\0");
  }
}

export function serveDesktopGuest(vm, signal, handle) {
  const listener = vm.vsock.listen(1024);
  const active = new Set();
  let stopped = false;
  function close() {
    if (stopped) return;
    stopped = true;
    listener.close();
    for (const stream of active) stream.close();
    signal.removeEventListener("abort", close);
  }
  signal.addEventListener("abort", close, { once: true });

  async function serve(stream) {
    const reader = stream.readable.getReader();
    const writer = stream.writable.getWriter();
    const timer = setTimeout(() => stream.close(), 3000);
    let status, bytes;
    try {
      const args = await receive(reader);
      clearTimeout(timer);
      if (stopped) return;
      const result = await handle(args);
      bytes = encoder.encode(JSON.stringify({ ok: true, result }) + "\n");
      if (bytes.length > maxReply) throw new Error("Response too large; inspect a single window");
      status = 0;
    } catch (error) {
      bytes = encoder.encode(JSON.stringify({ ok: false, error: String(error.message ?? error) }) + "\n");
      status = 1;
    } finally {
      clearTimeout(timer);
    }
    const header = new Uint8Array(5);
    header[0] = status;
    new DataView(header.buffer).setUint32(1, bytes.length, true);
    await writer.write(header);
    await writer.write(bytes);
    await writer.close();
  }

  void (async () => {
    for await (const stream of listener) {
      if (stopped || active.size >= 8) { stream.close(); continue; }
      active.add(stream);
      void serve(stream).catch(() => {}).finally(() => {
        active.delete(stream);
        stream.close();
      });
    }
  })().catch(close);
  return close;
}
