import { byteStream, listen, kernelConsole } from "./streams.mjs";
import { attachProcess, connectGuest, execProcess, spawnProcess } from "./process.mjs";

export async function loadKernelModule(url, { signal } = {}) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Kernel download failed: HTTP " + response.status);
  const unpacked = response.body.pipeThrough(new DecompressionStream("gzip"));
  return WebAssembly.compileStreaming(
    new Response(unpacked, { headers: { "Content-Type": "application/wasm" } }),
  );
}

// A callback may never settle. Remove the abort listener when either side wins.
async function withAbort(callback, signal) {
  signal.throwIfAborted();
  const canceled = Promise.withResolvers();
  const onAbort = () => canceled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([callback(), canceled.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function createKernel({
  kernel,
  initrd,
  cmdline,
  memoryMiB = 96,
  cpus = 1,
  jit = true,
  cpu = "kwemu",
  cpuQuantum = 1024,
  cpuProfile = false,
  cpuJit = false,
  shm,
  display,
  sound,
  soundIn,
  shared = true,
  onDisplay,
  onInput,
  net,
  mounts = {},
  disks = [],
  restore,
  signal,
  onProgress = () => {},
  onConsole,
}) {
  if (typeof WebAssembly.Suspending !== "function")
    throw new Error("This browser needs WebAssembly JSPI to run Linux");
  const rawNetwork = net && typeof net.send === "function" ? net : null;
  if (
    net &&
    !rawNetwork &&
    (net.tailscale || net.hostLoopback || (net.backend && net.backend.kind !== "wisp"))
  ) {
    throw new Error(
      "The Odin network host supports Wisp v1, registered fetch routes and raw Ethernet devices",
    );
  }
  const configured = net?.backend?.servers ?? [];
  const servers = (Array.isArray(configured) ? configured : [configured]).map((value) => {
    const url = new URL(value);
    if (!["wss:", "ws:"].includes(url.protocol) || url.username || url.password || url.hash)
      throw new TypeError("Invalid Wisp relay URL");
    return url.href;
  });
  const network = net
    ? {
        kind: rawNetwork ? "ethernet" : "gateway",
        mac: net.mac,
        servers,
        routes: net.routes ?? net.backend?.routes ?? {},
      }
    : null;
  const packed = restore instanceof Uint8Array;
  let savedMounts = restore?.devices?.vsock?.mounts;
  if (packed) {
    const { inspectSnapshot } = await import("./snapshot.mjs");
    const parsed = inspectSnapshot(restore);
    memoryMiB = parsed.memoryBytes / 1048576;
    shm ??= Object.hasOwn(parsed.state.devices ?? {}, "shm");
    savedMounts = parsed.state.devices?.vsock?.mounts;
  } else if (restore) {
    if (!(restore.memory instanceof Uint8Array))
      throw new TypeError("Snapshot needs a Uint8Array memory image");
    memoryMiB = restore.memory.byteLength / 1048576;
    shm ??= Object.hasOwn(restore.devices ?? {}, "shm");
  }
  if (disks.length > 1) throw new RangeError("The Odin host supports one data disk");
  if (!Number.isSafeInteger(cpuQuantum) || cpuQuantum < 0 || cpuQuantum > 0xffffffff)
    throw new RangeError("Invalid CPU reference quantum");
  if (cpu !== "kwemu" && cpu !== "hybrid" && cpu !== "odin")
    throw new RangeError("Unknown AArch64 CPU engine");
  if (cpus !== 1) throw new RangeError("The Odin browser host supports one CPU");
  if (!Number.isInteger(memoryMiB) || memoryMiB < 1 || memoryMiB > 2047)
    throw new RangeError("Invalid wasm32 guest memory size");
  signal?.throwIfAborted();
  const abort = new AbortController();
  const listeners = new Map();
  const requests = new Map();
  const terminals = new Set();
  const started = Promise.withResolvers();
  const probed = Promise.withResolvers();
  // A boot failure can arrive before a consumer requests the first socket.
  started.promise.catch(() => {});
  probed.promise.catch(() => {});
  const consoleOutput = kernelConsole();
  const decoders = onConsole ? [new TextDecoder(), new TextDecoder()] : null;
  const exited = Promise.withResolvers();
  let consoleInput, worker;
  let sequence = 0;
  let capturing = false;
  const stop = (
    error = new Error("Linux VM stopped"),
    result = { kind: "stopped", code: 0, reason: "stopped by the host" },
  ) => {
    if (abort.signal.aborted) return exited.promise;
    consoleOutput.close();
    exited.resolve(result);
    abort.abort(error);
    signal?.removeEventListener("abort", cancel);
    worker?.terminate();
    rawNetwork?.close?.();
    started.reject(error);
    probed.reject(error);
    for (const promise of requests.values()) promise.reject(error);
    requests.clear();
    for (const subscription of [...listeners.values()]) subscription.close();
    return exited.promise;
  };
  const cancel = () => stop(signal.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const [module, archive, sharedMemory] = await Promise.all([
      kernel instanceof WebAssembly.Module ? kernel : loadKernelModule(kernel, { signal: abort.signal }),
      restore
        ? new Uint8Array()
        : initrd instanceof Uint8Array
          ? initrd.slice()
          : fetch(initrd, { signal: abort.signal }).then(async (response) => {
              if (!response.ok) throw new Error("Initramfs download failed: HTTP " + response.status);
              return new Uint8Array(await response.arrayBuffer());
            }),
      shm
        ? import("./shm-client.mjs").then(({ sharedMemoryClient }) =>
            sharedMemoryClient((call) => ask("shm", { call }), abort.signal),
          )
        : undefined,
    ]);
    abort.signal.throwIfAborted();
    if (!restore) onProgress({ stage: "download", what: "initrd", done: true });
    worker = new Worker(new URL("worker.mjs", import.meta.url), {
      type: "module",
      name: "Madobe Odin Linux host",
    });
    worker.onerror = (event) =>
      stop(new Error(event.message), { kind: "fatal", code: 255, reason: event.message });
    const graphicsModule = display ? await import("./graphics-client.mjs") : null;
    const graphics = graphicsModule?.graphicsClient(
      (data) => worker.postMessage(data),
      () => ask("read-frame"),
      onDisplay,
      onInput,
    );
    const initialSize = graphicsModule?.displaySize(display);
    const audio =
      sound || soundIn
        ? (await import("./sound-client.mjs")).soundClient(
            sound,
            soundIn,
            shared,
            (data, transfer) => worker.postMessage(data, transfer),
            abort.signal,
          )
        : null;
    const adopted = new Map();
    let files, pendingFiles;
    worker.onmessage = ({ data }) => {
      switch (data.type) {
        case "start":
          onProgress({ stage: "start" });
          started.resolve();
          break;
        case "vsock":
          probed.resolve();
          break;
        case "net-ready":
          rawNetwork?.attach?.({
            receiveFrame(frame) {
              if (!abort.signal.aborted) worker.postMessage({ type: "net-receive", frame });
            },
          });
          break;
        case "net-transmit":
          if (!abort.signal.aborted) rawNetwork?.send(data.frame);
          break;
        case "net-stats":
          requests.get(data.request)?.resolve(data.stats);
          requests.delete(data.request);
          break;
        case "mount-state":
          try {
            worker.postMessage({ type: "mount-report", mounts: files?.save() });
          } catch (error) {
            worker.postMessage({ type: "mount-report", message: error.message, code: error.code });
          }
          break;
        case "adopted-stream":
        case "stream": {
          const stream = Object.assign(byteStream(data.port, abort.signal), {
            socketId: data.id,
            localPort: data.local,
            remotePort: data.remote,
          });
          if (data.type === "adopted-stream") {
            adopted.set(data.remote, stream);
            break;
          }
          if (data.request !== undefined) {
            const pending = requests.get(data.request);
            requests.delete(data.request);
            if (pending) pending.resolve(stream);
            else stream.close();
          } else {
            const listener = listeners.get(data.local);
            if (listener) listener.push(stream);
            else stream.close();
          }
          break;
        }
        case "refused":
          requests
            .get(data.request)
            ?.reject(Object.assign(new Error("Guest port is not listening"), { code: "ECONNREFUSED" }));
          requests.delete(data.request);
          break;
        case "snapshot":
          requests.get(data.request)?.resolve(data.snapshot);
          requests.delete(data.request);
          break;
        case "sound":
          audio?.receive(data);
          break;
        case "display-mode":
          graphics?.setMode(data.mode);
          break;
        case "evdev-mask":
          graphics?.setMask(data.mask);
          break;
        case "frame-result":
          requests.get(data.request)?.resolve(data.frame);
          requests.delete(data.request);
          break;
        case "shm-event":
          sharedMemory?.announce(data);
          break;
        case "shm-result":
          requests.get(data.request)?.resolve(data.result);
          requests.delete(data.request);
          break;
        case "request-error":
          requests.get(data.request)?.reject(Object.assign(new Error(data.message), { code: data.code }));
          requests.delete(data.request);
          break;
        case "cpu-stats":
        case "jit-stats":
          requests.get(data.request)?.resolve(data.stats);
          requests.delete(data.request);
          break;
        case "console":
          consoleOutput.emit(data.bytes);
          if (onConsole) onConsole(decoders[data.fd - 1].decode(data.bytes, { stream: true }));
          break;
        case "error":
          stop(new Error(data.message), { kind: "trap", code: 254, reason: data.message });
          break;
        case "halt":
          stop(new Error("Linux halted with status " + data.code), {
            kind: data.code === 253 ? "panic" : "halt",
            code: data.code,
            reason: data.code === 253 ? "kernel panic" : "halt",
          });
          break;
      }
    };
    const saved = packed
      ? restore.slice()
      : restore
        ? { ...restore, memory: restore.memory.slice() }
        : undefined;
    const transfers = [archive.buffer];
    if (saved) transfers.push(packed ? saved.buffer : saved.memory.buffer);
    worker.postMessage(
      {
        type: "boot",
        kernel: module,
        archive,
        cmdline,
        memoryMiB,
        jit,
        cpu,
        cpuQuantum,
        cpuProfile,
        cpuJit,
        shm: !!shm,
        network,
        display: initialSize,
        sound: audio?.options,
        disks,
        restore: saved,
      },
      transfers,
    );
    await started.promise;
    const vsock = {
      async connect(port, signal) {
        if (!Number.isInteger(port) || port < 1 || port > 0xffffffff)
          throw new RangeError("Invalid vsock port");
        abort.signal.throwIfAborted();
        signal?.throwIfAborted();
        const request = ++sequence;
        const pending = Promise.withResolvers();
        const cancel = () => pending.reject(signal.reason);
        signal?.addEventListener("abort", cancel, { once: true });
        // Linux probes VSOCK during boot. A late connection after cancellation
        // is closed by the message handler when it finds no waiting caller.
        probed.promise.then(() => {
          if (abort.signal.aborted) {
            pending.reject(abort.signal.reason);
            return;
          }
          if (signal?.aborted) return;
          requests.set(request, pending);
          worker.postMessage({ type: "connect", request, port });
        }, pending.reject);
        try {
          return await pending.promise;
        } finally {
          requests.delete(request);
          signal?.removeEventListener("abort", cancel);
        }
      },
      listen(port) {
        abort.signal.throwIfAborted();
        if (!Number.isInteger(port) || port < 1 || port > 0xffffffff || listeners.has(port))
          throw new Error("Invalid or duplicate vsock port");
        if (listeners.size >= 16) throw new Error("No free vsock listeners");
        const subscription = listen(() => {
          listeners.delete(port);
          if (!abort.signal.aborted) worker.postMessage({ type: "listen", port, on: false });
        });
        listeners.set(port, subscription);
        worker.postMessage({ type: "listen", port, on: true });
        return subscription;
      },
    };
    async function agent(port, signal) {
      for (;;) {
        try {
          return await vsock.connect(port, signal);
        } catch (error) {
          if (error.code !== "ECONNREFUSED") throw error;
          signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    }
    function ask(type, options = {}) {
      abort.signal.throwIfAborted();
      const request = ++sequence;
      const pending = Promise.withResolvers();
      requests.set(request, pending);
      worker.postMessage({ type, request, ...options });
      return pending.promise;
    }
    async function trackTerminal(opening) {
      const session = await opening;
      if (session.sessionId !== undefined) {
        terminals.add(session);
        const ended = () => terminals.delete(session);
        session.ended.then(ended, ended);
      }
      return session;
    }
    function fileService() {
      return (pendingFiles ??= import("./mounts.mjs")
        .then(({ mountService }) => mountService(machine, abort.signal))
        .then(
          (service) => (files = service),
          (error) => {
            pendingFiles = undefined;
            throw error;
          },
        ));
    }
    const machine = {
      memoryMiB,
      get mounts() {
        return new Map(files?.mounts);
      },
      async mount(path, source, options) {
        if (capturing) throw new Error("Cannot add a filesystem during a VM snapshot");
        const service = await fileService();
        if (capturing) throw new Error("Cannot add a filesystem during a VM snapshot");
        return service.mount(path, source, options);
      },
      vsock,
      shm: sharedMemory?.api,
      memory64: false,
      transport: "messages",
      exited: exited.promise,
      get output() {
        return consoleOutput.stream;
      },
      onOutput: (listener) => consoleOutput.listen(listener),
      get input() {
        return (consoleInput ??= new WritableStream({ write: (chunk) => machine.write(chunk) }));
      },
      write(chunk) {
        if (!abort.signal.aborted) machine.sendInput(chunk);
      },
      resize(cols, rows) {
        if (abort.signal.aborted) return;
        machine.setConsoleSize(cols, rows);
        if (typeof display === "function") machine.updateDisplaySize();
      },
      stop: ({ code = 0, reason = "stopped by the host" } = {}) =>
        stop(new Error(reason), { code, reason, kind: "stopped" }),
      cpuStats: () => ask("cpu-stats"),
      watchCpu(start, end) {
        if (![start, end].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 2 ** 48) || end < start)
          throw new RangeError("Invalid CPU observation range");
        return ask("cpu-watch", { start, end });
      },
      get sound() {
        return audio?.output;
      },
      get soundIn() {
        return audio?.input;
      },
      display: graphics?.display,
      evdev: graphics?.evdev,
      frame: (out) => graphics?.frame(out) ?? null,
      readFrame: (out) => graphics?.readFrame(out) ?? Promise.resolve(null),
      requestFrame: () => graphics?.requestFrame(),
      updateDisplaySize() {
        if (graphics) worker.postMessage({ type: "display-size", size: graphicsModule.displaySize(display) });
      },
      netStats: () => ask("net-stats"),
      jitStats: () => ask("jit-stats"),
      async snapshot({
        stop: halt = false,
        format = "object",
        commit,
        hold,
        commitTimeoutMs = 30000,
        parkTimeoutMs = 2000,
        dropCaches = halt || !!commit,
      } = {}) {
        if (format !== "object" && format !== "bytes") throw new TypeError("Unknown snapshot format");
        if (commit !== undefined && typeof commit !== "function")
          throw new TypeError("Expected a snapshot commit function");
        if (hold !== undefined && (typeof hold !== "function" || !commit))
          throw new TypeError("A snapshot hold needs a commit function");
        if (!Number.isSafeInteger(commitTimeoutMs) || commitTimeoutMs < 0)
          throw new RangeError("Invalid snapshot commit timeout");
        if (!Number.isSafeInteger(parkTimeoutMs) || parkTimeoutMs < 0)
          throw new RangeError("Invalid snapshot park timeout");
        if (capturing) throw new Error("A snapshot is already in progress");
        capturing = true;
        try {
          const ttys = [...terminals].map(({ sessionId: id, pid, pts, rows, cols }) => ({
            id,
            pid,
            pts,
            rows,
            cols,
          }));
          const deadline = performance.now() + parkTimeoutMs;
          const options = {
            stop: halt,
            hold: !!commit,
            dropCaches,
            format,
            ttys,
            withMounts: !!files?.mounts.size,
          };
          let state;
          for (;;) {
            try {
              state = await ask("snapshot", options);
              break;
            } catch (error) {
              if (error.code !== "EBUSY" || performance.now() >= deadline) throw error;
              await new Promise((resolve) => setTimeout(resolve, 40));
            }
          }
          if (commit) {
            const deadline = new AbortController();
            const commitSignal = AbortSignal.any([abort.signal, deadline.signal]);
            const timer = setTimeout(
              () => deadline.abort(new Error("Snapshot commit timed out")),
              commitTimeoutMs,
            );
            try {
              await withAbort(() => commit(state, commitSignal), commitSignal);
            } catch (error) {
              if (!abort.signal.aborted) worker.postMessage({ type: "snapshot-continue" });
              throw error;
            } finally {
              clearTimeout(timer);
            }
            if (hold) {
              let decision;
              try {
                decision = await withAbort(() => hold(state, abort.signal), abort.signal);
              } catch {
                /* A committed snapshot can be resumed if the holder ends. */
              }
              if (decision === "continue" && !abort.signal.aborted) {
                worker.postMessage({ type: "snapshot-continue" });
                return state;
              }
            }
            stop(undefined, { code: 0, reason: "stopped after a snapshot", kind: "stopped" });
          } else if (halt) stop(undefined, { code: 0, reason: "stopped after a snapshot", kind: "stopped" });
          return state;
        } finally {
          capturing = false;
        }
      },
      sendInput(input) {
        abort.signal.throwIfAborted();
        const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
        if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected console text or bytes");
        worker.postMessage({ type: "input", bytes });
      },
      setConsoleSize(cols, rows) {
        if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 65535))
          throw new RangeError("Invalid console size");
        abort.signal.throwIfAborted();
        worker.postMessage({ type: "console-size", cols, rows });
      },
      connect: (port, opts) => connectGuest(agent, port, opts),
      exec: (file, args, opts) => execProcess(agent, file, args, opts),
      spawn: (file, args, opts) => trackTerminal(spawnProcess(agent, file, args, opts)),
      attach: (session, opts) => trackTerminal(attachProcess(agent, session, opts)),
    };
    if (Object.keys(mounts).length || savedMounts?.mounts?.length) {
      const { mountSources } = await import("./mounts.mjs");
      const supplied = mountSources(mounts);
      if (savedMounts?.mounts?.length) {
        const service = await fileService();
        await service.restore(savedMounts, supplied, adopted);
        worker.postMessage({ type: "mounts-ready" });
      }
      for (const [path, spec] of supplied)
        await machine.mount(path, spec.source, { readOnly: spec.readOnly });
    }
    return machine;
  } catch (error) {
    stop(error);
    throw error;
  }
}
