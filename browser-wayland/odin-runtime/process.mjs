// kwtty v1 is the guest kwbox agent's framed protocol over VSOCK port 1022.
const utf8 = new TextEncoder();
const text = new TextDecoder();
const OPEN = 1,
  DATA = 2,
  RESIZE = 3,
  EXIT = 4,
  ERROR = 5,
  SIGNAL = 6,
  EOF = 7,
  STDERR = 8;
const knownSignals = new Set(
  "HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH IO PWR SYS".split(
    " ",
  ),
);
function frame(type, payload = new Uint8Array(), flags = 0) {
  if (payload.length > 65535) throw new RangeError("kwtty frame is too large");
  const data = new Uint8Array(4 + payload.length);
  data[0] = type;
  data[1] = flags;
  new DataView(data.buffer).setUint16(2, payload.length, true);
  data.set(payload, 4);
  return data;
}
function terminalSize(cols, rows, xpixel = 0, ypixel = 0) {
  const size = new Uint8Array(8);
  const view = new DataView(size.buffer);
  for (const [index, n] of [rows, cols, xpixel, ypixel].entries()) {
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new RangeError("Invalid terminal dimensions");
    view.setUint16(index * 2, n, true);
  }
  return size;
}

function openRequest(file, args, pipes, options, sessionId, attach) {
  const head = new Uint8Array(10);
  const view = new DataView(head.buffer);
  view.setUint16(0, 1, true);
  if (!pipes)
    head.set(terminalSize(options.cols ?? 80, options.rows ?? 24, options.xpixel, options.ypixel), 2);
  const parts = [head];
  function option(tag, value) {
    if (typeof value === "string" && value.includes("\0")) throw new TypeError("NUL in process argument");
    const bytes = typeof value === "string" ? utf8.encode(value) : value;
    if (bytes.length > 65535) throw new RangeError("kwtty option is too large");
    parts.push(Uint8Array.of(tag, bytes.length & 255, bytes.length >> 8), bytes);
  }
  if (!pipes) option(1, options.term ?? "xterm-256color");
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!key || key.includes("=")) throw new TypeError("Invalid environment variable");
    option(2, key + "=" + value);
  }
  if (file !== undefined) {
    if (!file) throw new RangeError("Empty guest program name");
    for (const arg of [file, ...args]) option(0x83, arg);
  } else if (args.length) throw new RangeError("Arguments need a guest program");
  if (options.cwd !== undefined) {
    if (!options.cwd) throw new RangeError("Empty working directory");
    option(0x84, options.cwd);
  }
  if (pipes) option(0x85, "");
  if (options.user !== undefined) {
    const valid =
      typeof options.user === "number"
        ? Number.isInteger(options.user) && options.user >= 0 && options.user <= 0xffffffff
        : typeof options.user === "string" && /^[^\0:\n]{1,64}$/.test(options.user);
    if (!valid) throw new RangeError("Invalid guest user");
  }
  option(
    options.user === undefined || options.user === 0 || options.user === "root" ? 7 : 0x87,
    String(options.user ?? ""),
  );
  if (sessionId !== undefined) {
    if (pipes || typeof sessionId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(sessionId))
      throw new RangeError("Invalid detachable terminal session");
    if (attach) {
      option(0x89, sessionId);
      if (options.replay !== false) option(10, "");
    } else {
      const wait = options.detachTimeout ?? 0;
      if (!Number.isInteger(wait) || wait < 0 || wait > 0xffffffff)
        throw new RangeError("Invalid detach timeout");
      const id = utf8.encode(sessionId);
      const value = new Uint8Array(4 + id.length);
      new DataView(value.buffer).setUint32(0, wait, true);
      value.set(id, 4);
      option(8, value);
    }
  }
  const len = parts.reduce((sum, part) => sum + part.length, 0);
  if (len > 65535) throw new RangeError("Command is too large");
  const payload = new Uint8Array(len);
  let offset = 0;
  for (const part of parts) {
    payload.set(part, offset);
    offset += part.length;
  }
  return frame(OPEN, payload);
}

async function* frames(readable) {
  let rest = new Uint8Array();
  for await (const chunk of readable) {
    let bytes = chunk;
    if (rest.length) {
      bytes = new Uint8Array(rest.length + chunk.length);
      bytes.set(rest);
      bytes.set(chunk, rest.length);
    }
    let i = 0;
    while (i + 4 <= bytes.length) {
      const len = bytes[i + 2] + 256 * bytes[i + 3];
      if (i + 4 + len > bytes.length) break;
      yield { type: bytes[i], flags: bytes[i + 1], value: bytes.subarray(i + 4, i + 4 + len) };
      i += 4 + len;
    }
    rest = bytes.slice(i);
  }
  if (rest.length) throw new Error("Truncated kwtty frame");
}

// At most one frame waits for a reader. Canceling one pipe discards that pipe
// while allowing the other pipe and the final EXIT to keep making progress.
function outputPipe() {
  let controller;
  let demand;
  let closed = false;
  const readable = new ReadableStream({
    start(sink) {
      controller = sink;
    },
    pull() {
      demand?.resolve();
    },
    cancel() {
      closed = true;
      demand?.resolve();
    },
  });
  return {
    readable,
    async write(bytes) {
      if (!closed && controller.desiredSize === 0) {
        demand = Promise.withResolvers();
        await demand.promise;
        demand = undefined;
      }
      if (!closed) controller.enqueue(bytes);
    },
    end(error) {
      if (closed) return;
      closed = true;
      if (error) controller.error(error);
      else controller.close();
      demand?.resolve();
    },
  };
}

export function attachProcess(connect, session, options = {}) {
  const saved = typeof session === "string" ? { id: session } : session;
  if (typeof saved?.id !== "string") throw new TypeError("Expected a detachable session ID");
  return spawnProcess(connect, undefined, [], { cols: saved.cols, rows: saved.rows, ...options }, saved.id);
}

export async function spawnProcess(connect, file, args = [], options = {}, attachId) {
  const pipes = options.pty === false;
  const sessionId = attachId ?? (options.detachable ? crypto.randomUUID() : undefined);
  const request = openRequest(file, args, pipes, options, sessionId, attachId !== undefined);
  const deadline = AbortSignal.timeout(options.timeout ?? 30000);
  const startup = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const stream = await connect(options.port ?? 1022, startup);
  const sender = stream.writable.getWriter();
  const stdout = outputPipe();
  const stderr = pipes ? outputPipe() : null;
  const opened = Promise.withResolvers();
  const finished = Promise.withResolvers();
  finished.promise.catch(() => {});
  let done = false;
  let exitCode = null;
  function finish(end, error) {
    if (done) return;
    done = true;
    if (error) {
      opened.reject(error);
      finished.reject(error);
    } else {
      exitCode = end.type === "exit" ? end.code : null;
      finished.resolve(end);
    }
    stdout.end(error);
    stderr?.end(error);
    void stream.close();
  }
  const cancelSetup = () => finish(null, startup.reason);
  startup.addEventListener("abort", cancelSetup, { once: true });
  if (startup.aborted) cancelSetup();
  stream.closed.then(({ error }) => {
    if (error) {
      opened.reject(error);
      finish({ type: "lost" });
    }
  });
  async function pump() {
    let running = false;
    try {
      await sender.write(request);
      for await (const { type, flags, value } of frames(stream.readable)) {
        if (done) return;
        if (type === ERROR) {
          const message = text.decode(value);
          const missing =
            attachId !== undefined && (message.startsWith("ENOENT:") || /critical OPEN option/.test(message));
          throw Object.assign(new Error("kwtty: " + message), { code: missing ? "ENOENT" : "EREMOTE" });
        }
        if (!running) {
          if (type !== OPEN || value.length < 14) throw new Error("Invalid kwtty OPENED");
          const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
          const version = view.getUint16(0, true);
          const features = view.getUint32(2, true);
          if (version !== 1 || (pipes && !(features & 1))) throw new Error("Unsupported kwtty session");
          running = true;
          opened.resolve({ version, features, pid: view.getUint32(6, true), pts: view.getUint32(10, true) });
        } else if (type === DATA) await stdout.write(value);
        else if (type === STDERR && stderr) await stderr.write(value);
        else if (type === EXIT) {
          if (value.length < 3 || value[0] > 1) throw new Error("Invalid kwtty EXIT");
          finish(
            value[0]
              ? { type: "signal", signal: value[1], coreDumped: Boolean(value[2]) }
              : { type: "exit", code: value[1] },
          );
          return;
        } else if (flags & 1) throw new Error("Unsupported critical kwtty frame " + type);
      }
      if (running) finish({ type: "lost" });
      else throw new Error("Guest closed before handshake");
    } catch (error) {
      finish(null, error);
    }
  }
  void pump();
  let info;
  try {
    info = await opened.promise;
  } finally {
    startup.removeEventListener("abort", cancelSetup);
  }

  async function write(input) {
    const bytes = typeof input === "string" ? utf8.encode(input) : input;
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Process input must be a string or Uint8Array");
    if (done) throw Object.assign(new Error("Guest process ended"), { code: "EPIPE" });
    for (let i = 0; i < bytes.length; i += 4096) await sender.write(frame(DATA, bytes.subarray(i, i + 4096)));
  }
  function kill(signal = "HUP") {
    const name = signal.replace(/^SIG/, "");
    if (!knownSignals.has(name)) throw new RangeError("Unknown guest signal " + signal);
    if (!done) return sender.write(frame(SIGNAL, utf8.encode(name), 1));
  }
  function close() {
    finish({ type: "closed" });
    return stream.closed;
  }
  const session = {
    pid: info.pid,
    version: info.version,
    features: info.features,
    get exitCode() {
      return exitCode;
    },
    ended: finished.promise,
    kill,
    close,
    [Symbol.asyncDispose]: close,
  };
  if (pipes)
    return Object.assign(session, {
      stdin: new WritableStream({
        write,
        close: () => (done ? undefined : sender.write(frame(EOF))),
        abort: close,
      }),
      stdout: stdout.readable,
      stderr: stderr.readable,
    });
  return Object.assign(session, {
    pts: info.pts,
    sessionId: info.features & 8 ? sessionId : undefined,
    cols: options.cols ?? 80,
    rows: options.rows ?? 24,
    output: stdout.readable,
    write,
    resize(cols, rows, xpixel, ypixel) {
      const size = terminalSize(cols, rows, xpixel, ypixel);
      this.cols = cols;
      this.rows = rows;
      if (!done) return sender.write(frame(RESIZE, size));
    },
  });
}

export async function execProcess(connect, file, args, opts = {}) {
  const maxBuffer = opts.maxBuffer ?? 64 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 0) throw new RangeError("Invalid maxBuffer");
  const process = await spawnProcess(connect, file, args, { ...opts, pty: false });
  async function collect(stream) {
    const parts = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > maxBuffer)
        throw Object.assign(new RangeError("Guest process output exceeds maxBuffer"), { code: "ENOBUFS" });
      parts.push(chunk);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of parts) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return opts.encoding === "buffer" ? bytes : text.decode(bytes);
  }
  const input = process.stdin.getWriter();
  async function feed() {
    try {
      if (opts.input?.length) await input.write(opts.input);
      await input.close();
    } catch (error) {
      // A short-lived process can exit before the host sends EOF.
      if (error.code !== "EPIPE") throw error;
    }
  }
  const canceled = Promise.withResolvers();
  const cancel = () => canceled.reject(opts.signal.reason);
  opts.signal?.addEventListener("abort", cancel, { once: true });
  if (opts.signal?.aborted) cancel();
  try {
    const [stdout, stderr, end] = await Promise.race([
      Promise.all([collect(process.stdout), collect(process.stderr), process.ended, feed()]),
      canceled.promise,
    ]);
    if (end.type !== "exit" && end.type !== "signal") throw new Error("Guest process connection " + end.type);
    return {
      stdout,
      stderr,
      exitCode: end.type === "exit" ? end.code : null,
      signal: end.type === "signal" ? end.signal : null,
    };
  } catch (error) {
    await process.kill("KILL")?.catch(() => {});
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", cancel);
    void process.close();
  }
}

// After OPENED, kwtty CONNECT switches the same stream to raw TCP bytes.
// The peer may send its greeting in the very same VSOCK packet as OPENED.
export async function connectGuest(connect, port, options = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("Invalid guest TCP port");
  const deadline = AbortSignal.timeout(options.timeout ?? 30000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const stream = await connect(options.ttyPort ?? 1022, signal);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const cancel = () => {
    void reader.cancel(signal.reason);
    void stream.close();
  };
  signal.addEventListener("abort", cancel, { once: true });
  let rest = new Uint8Array();
  try {
    signal.throwIfAborted();
    const open = new Uint8Array(15);
    open[0] = 1;
    open.set([0x86, 2, 0, port & 255, port >>> 8], 10);
    await writer.write(frame(OPEN, open));
    let length = 0;
    while (rest.length < 4 || rest.length < 4 + length) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) throw new Error("Guest closed before TCP handshake");
      const data = new Uint8Array(rest.length + value.length);
      data.set(rest);
      data.set(value, rest.length);
      rest = data;
      if (rest.length >= 4) length = rest[2] + 256 * rest[3];
    }
    if (rest[0] === ERROR) {
      const message = text.decode(rest.subarray(4, 4 + length));
      throw Object.assign(new Error(message), {
        code: message.startsWith("ECONNREFUSED:") ? "ECONNREFUSED" : "EREMOTE",
      });
    }
    if (rest[0] !== OPEN || length < 14 || rest[4] !== 1 || rest[5] !== 0 || !(rest[6] & 2))
      throw new Error("Guest does not support TCP connections");
    rest = rest.slice(4 + length);
  } catch (error) {
    void stream.close();
    throw error;
  } finally {
    writer.releaseLock();
    signal.removeEventListener("abort", cancel);
  }
  const readable = new ReadableStream(
    {
      async pull(controller) {
        if (rest.length) {
          controller.enqueue(rest);
          rest = new Uint8Array();
          return;
        }
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return {
    port,
    readable,
    writable: stream.writable,
    closed: stream.closed,
    close: stream.close,
    [Symbol.asyncDispose]: stream.close,
  };
}
