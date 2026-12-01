// Multiplex a caller-supplied Wisp v1 WebSocket. The Odin gateway encodes
// the records. Browser sends are gated by per-stream packet credits.
export function wispTransport(core, servers, stats) {
  const streams = new Map(),
    text = new TextEncoder();
  const address = core.wisp_buffer();
  const buffer = () => new Uint8Array(core.memory.buffer);
  let socket,
    attempting,
    initialCredit = 0,
    next = 0,
    flushPending = false,
    backoff;
  function record(kind, stream, payload) {
    const n = core.wisp_record(kind, stream.id, payload?.length ?? 0, stream.protocol, stream.port);
    if (!n) throw new Error("Invalid Wisp record");
    const mem = buffer();
    if (payload) mem.set(payload, address + (kind === 1 ? 8 : 5));
    socket.send(mem.slice(address, address + n));
  }
  function finish(s, reason) {
    if (!streams.delete(s.id)) return;
    s.queue.length = 0;
    s.queued = 0;
    s.callbacks.closed(reason);
  }
  function disconnect(ws) {
    if (socket !== ws) return;
    socket = undefined;
    initialCredit = 0;
    clearTimeout(backoff);
    backoff = undefined;
    for (const s of [...streams.values()]) finish(s, 3);
  }
  function flush() {
    flushPending = false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const s of streams.values()) {
      if (!s.open) {
        record(1, s, text.encode(s.host));
        s.open = true;
        s.credit = initialCredit;
      }
      while (s.queue.length && (s.protocol === 2 || s.credit > 0)) {
        if (socket.bufferedAmount > 1 << 20) {
          backoff ??= setTimeout(() => {
            backoff = undefined;
            schedule();
          }, 10);
          return;
        }
        const bytes = s.queue.shift();
        s.queued -= bytes.length;
        record(2, s, bytes);
        if (s.protocol === 1) s.credit--;
        stats.wispTxBytes += bytes.length;
        s.callbacks.sent?.(bytes.length);
      }
    }
  }
  function schedule() {
    if (!flushPending) {
      flushPending = true;
      queueMicrotask(flush);
    }
  }
  function decode(bytes) {
    if (bytes.length < 5) return null;
    // DATA messages can exceed the control scratch buffer in the server-to-client direction.
    const n = bytes[0] === 2 ? 5 : bytes.length;
    if (n > 9) return null;
    buffer().set(bytes.subarray(0, Math.min(n, 9)), address);
    const fields = core.wisp_decode(n);
    return fields < 0n
      ? null
      : { kind: Number(fields & 255n), id: Number(fields >> 8n), value: core.wisp_value() >>> 0 };
  }
  function receive(ws, bytes) {
    const m = decode(bytes);
    if (!m) {
      ws.close(1002, "Invalid Wisp record");
      return;
    }
    const s = streams.get(m.id);
    if (!s || !s.open) return;
    if (m.kind === 3 && s.protocol === 1) {
      s.credit = m.value;
      schedule();
    } else if (m.kind === 4) finish(s, m.value);
    else if (m.kind === 2) {
      stats.wispRxBytes += bytes.length - 5;
      s.callbacks.data(bytes.subarray(5));
    }
  }
  function handshake(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => ws.close(), 5000);
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        reject(new Error("Wisp handshake failed"));
        disconnect(ws);
      };
      ws.onmessage = ({ data }) => {
        const bytes = new Uint8Array(data),
          m = decode(bytes);
        if (m?.kind !== 3 || m.id !== 0) {
          ws.close(1002, "Expected Wisp v1 credit");
          return;
        }
        clearTimeout(timer);
        socket = ws;
        initialCredit = m.value;
        stats.wispConnections++;
        ws.onmessage = ({ data }) => receive(ws, new Uint8Array(data));
        resolve();
        schedule();
      };
    });
  }
  async function connect() {
    for (const url of servers) {
      try {
        await handshake(url);
        return;
      } catch {
        /* Try the next configured relay. */
      }
    }
    for (const s of [...streams.values()]) finish(s, 3);
  }
  return {
    open(protocol, host, port, callbacks) {
      do {
        next = (next + 1) >>> 0;
      } while (!next || streams.has(next));
      const s = { id: next, protocol, host, port, callbacks, queue: [], queued: 0, credit: 0, open: false };
      streams.set(s.id, s);
      if (!socket && !attempting)
        attempting = connect().finally(() => {
          attempting = undefined;
        });
      schedule();
      return {
        write(bytes) {
          if (!streams.has(s.id)) return;
          if (protocol === 2 && (s.queue.length >= 32 || s.queued + bytes.length > 262144)) {
            stats.wispUdpDropped++;
            return;
          }
          s.queue.push(bytes);
          s.queued += bytes.length;
          schedule();
        },
        close() {
          if (!streams.delete(s.id)) return;
          if (s.open && socket?.readyState === WebSocket.OPEN) record(4, s);
          s.queue.length = 0;
        },
      };
    },
  };
}
