import { jitEngine } from "./jit.mjs";

// Browser-only primitives for the Odin host. The Linux kernel has its own memory.
let booted = false;
let dispatch;
self.onmessage = ({ data }) => {
  if (data.type === "boot" && !booted) {
    booted = true;
    boot(data).catch(failed);
  } else dispatch?.(data);
};
function failed(error) {
  postMessage({ type: "error", message: error?.stack || String(error) });
}
async function boot({
  kernel,
  archive,
  cmdline,
  memoryMiB,
  jit,
  cpu,
  cpuQuantum,
  cpuProfile,
  cpuJit,
  shm,
  network,
  display,
  sound,
  disks,
  restore,
}) {
  const resuming = Boolean(restore);
  let packed;
  if (restore instanceof Uint8Array) {
    const { inspectSnapshot } = await import("./snapshot.mjs");
    packed = inspectSnapshot(restore);
    restore = packed.state;
  }
  const pages = memoryMiB * 16;
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const bytes = new Uint8Array(memory.buffer);
  const view = new DataView(memory.buffer);
  const engine = jitEngine(memory);
  let hostBytes, hostCore, irq, wake, outbound;
  const packets = [],
    streams = new Map(),
    connecting = new Map();
  let snapshotRequest, snapshotMemory, fingerprint, socketConfig;
  let resumeSnapshot, mountReport;
  const restoredFiles = Promise.withResolvers();
  const creditFields = ["rxCnt", "fwdCnt", "sentFwd", "peerBufAlloc", "peerFwdCnt", "txCnt"];
  let clockOffset = 0,
    consoleSize = 0,
    inputBytes = 0,
    inputOffset = 0;
  const input = [];
  const consoleDecoders = [new TextDecoder(), new TextDecoder()];
  const monotonic = () => performance.now() + clockOffset;
  function raise(mask) {
    view.setUint32(irq, view.getUint32(irq, true) | mask, true);
    wake?.();
  }
  function consoleInput(data) {
    if (data.length) {
      input.push(data);
      inputBytes += data.length;
      raise(1 << 1);
    }
  }
  function readConsole(ptr, size) {
    let used = 0;
    while (used < size && input.length) {
      const part = input[0];
      const count = Math.min(size - used, part.length - inputOffset);
      bytes.set(part.subarray(inputOffset, inputOffset + count), ptr + used);
      used += count;
      inputOffset += count;
      inputBytes -= count;
      if (inputOffset === part.length) {
        input.shift();
        inputOffset = 0;
      }
    }
    return used;
  }
  function savedInput() {
    const data = new Uint8Array(inputBytes);
    let offset = 0;
    for (let i = 0; i < input.length; i++) {
      const part = i === 0 ? input[i].subarray(inputOffset) : input[i];
      data.set(part, offset);
      offset += part.length;
    }
    return data;
  }
  const stringAt = (ptr, limit) => {
    const s = bytes.subarray(Number(ptr), Number(ptr) + limit);
    const end = s.indexOf(0);
    return new TextDecoder().decode(end < 0 ? s : s.subarray(0, end));
  };
  function flush(id) {
    const stream = streams.get(id);
    if (!stream?.write) return;
    const write = stream.write;
    outbound = write.bytes;
    while (write.offset < write.bytes.length) {
      const n = hostCore.vsock_write(id, write.offset, write.bytes.length - write.offset);
      if (n <= 0) {
        outbound = undefined;
        if (n < 0) {
          stream.write = null;
          stream.port.postMessage({ type: "write-error" });
        }
        return;
      }
      write.offset += n;
    }
    outbound = undefined;
    stream.write = null;
    stream.port.postMessage({ type: "written" });
  }
  function streamEvent(event, id, local, remote, ptr, size) {
    if (event === 1 || event === 2 || event === 7) {
      const { port1, port2 } = new MessageChannel();
      streams.set(id, { port: port1, write: null });
      port1.onmessage = ({ data }) => {
        if (data.type === "write") {
          const s = streams.get(id);
          if (!s || s.write) {
            port1.postMessage({ type: "write-error" });
            return;
          }
          s.write = { bytes: data.bytes, offset: 0 };
          flush(id);
        } else if (data.type === "consumed") hostCore.vsock_consumed(id, data.bytes);
        else if (data.type === "shutdown") hostCore.vsock_shutdown(id, data.flags);
      };
      postMessage(
        {
          type: event === 7 ? "adopted-stream" : "stream",
          id,
          // Wasm i32 returns a signed Number. AF_VSOCK ephemeral ports use all 32 bits.
          local: local >>> 0,
          remote: remote >>> 0,
          request: connecting.get(id),
          port: port2,
        },
        [port2],
      );
      connecting.delete(id);
      return;
    }
    const stream = streams.get(id);
    if (event === 5 && !stream && connecting.has(id)) {
      postMessage({ type: "refused", request: connecting.get(id) });
      connecting.delete(id);
    }
    if (!stream) return;
    if (event === 3) {
      const data = bytes.slice(ptr, ptr + size);
      stream.port.postMessage({ type: "data", bytes: data }, [data.buffer]);
    } else if (event === 4) stream.port.postMessage({ type: "eof" });
    else if (event === 5) {
      stream.port.postMessage({ type: "closed", reset: Boolean(size) });
      stream.port.close();
      streams.delete(id);
    } else if (event === 6) queueMicrotask(() => flush(id));
  }
  if (restore && (restore.disks ?? []).length !== disks.length)
    throw new Error("Snapshot disk configuration has changed");
  const disk = disks?.length
    ? await (
        await import("./disk.mjs")
      ).openDisk(disks[0], bytes, (req, status) => hostCore.block_complete(req, status), restore?.disks?.[0])
    : null;
  const absent = () => {
    throw new Error("No Linux block device mounted");
  };
  const hostFile = cpu !== "kwemu" ? "host-cpu.wasm" : "host.wasm";
  const hostModule = WebAssembly.compileStreaming(fetch(new URL(hostFile, import.meta.url)));
  // The CPU build uses two Wasm memories. LLVM's ordinary Odin pointers use
  // the host's private RAM, while scalar CPU accessors read Linux RAM directly.
  const scalarMemory = {
    fill_guest: (p, value, n) => bytes.fill(value, p, p + n),
    copy_guest: (d, s, n) => bytes.copyWithin(d, s, s + n),
    get_u8: (p) => view.getUint8(p),
    get_u32: (p) => view.getUint32(p, true),
    read_u64: (p) => view.getBigUint64(p, true),
    put_u8: (p, value) => view.setUint8(p, value),
    put_u32: (p, value) => view.setUint32(p, value, true),
    write_u64: (p, value) => view.setBigUint64(p, value, true),
  };
  const shared = shm
    ? (await import("./shm-device.mjs")).sharedMemoryDevice(
        bytes,
        () => hostCore,
        () => hostBytes.subarray(hostCore.shm_name_buffer(), hostCore.shm_name_buffer() + 256),
        () => raise(1 << 7),
        (event) => postMessage({ type: "shm-event", ...event }),
      )
    : undefined;
  let nic, router;
  if (network) {
    const { ethernetDevice, macBytes } = await import("./ethernet.mjs");
    const mac = macBytes(network.mac);
    nic = ethernetDevice(
      bytes,
      mac,
      () => raise(1 << 2),
      (frame) => {
        if (router) router.send(frame);
        else postMessage({ type: "net-transmit", frame }, [frame.buffer]);
      },
    );
    if (network.kind === "gateway") {
      const { createGateway } = await import("./gateway.mjs");
      router = await createGateway(nic, network.routes, network.servers);
    }
  }
  const loopModules = [];
  const hostImports = {
    loop_jit: {
      install_loop(slot, p, n) {
        try {
          const m = new WebAssembly.Module(hostBytes.subarray(p, p + n));
          loopModules[slot] = new WebAssembly.Instance(m, { env: { memory } }).exports.run;
          return 1;
        } catch (error) {
          return 0;
        }
      },
      execute_loop: (slot, regs, limit) => loopModules[slot](regs, limit),
    },
    ethernet: nic?.imports ?? { transmit_frame: () => {}, receive_length: () => 0, receive_frame: () => 0 },
    env: { memory },
    scalar_memory: scalarMemory,
    shm_transport: shared?.transport ?? { shm_run: () => {} },
    cpu_engine: {
      illegal_instruction: (pc, word) => {
        if (cpuProfile) console.debug("Odin A64 trap", pc.toString(16), (word >>> 0).toString(16));
      },
      reference_run: (cpu, regs) => linux.madobe_reference_cpu(cpu, regs),
      notify_store:
        cpu === "odin" ? () => {} : (state, address, size) => linux.madobe_code_store(state, address, size),
    },
    snapshot_host: { copy_pages: (start, n) => snapshotMemory.set(bytes.subarray(start, start + n), start) },
    block_store: {
      ...(disk?.imports ?? { disk_begin: absent, disk_piece: absent, disk_submit: absent }),
      raise_disk_irq: () => raise(1 << 3),
    },
    jit_engine: engine.imports,
    guest: {
      console_available: () => inputBytes,
      read_console: readConsole,
      copy_to_guest: (p, src, n) => bytes.set(hostBytes.subarray(src, src + n), p),
      copy_boot_asset: (p, offset, n) => bytes.set(archive.subarray(offset, offset + n), p),
      write_console: (fd, p, n) =>
        postMessage({
          type: "console",
          fd,
          text: consoleDecoders[fd - 1].decode(bytes.subarray(p, p + n), { stream: true }),
        }),
    },
    transport: {
      queue_packet(header, offset, n) {
        const packet = new Uint8Array(44 + n);
        packet.set(hostBytes.subarray(header, header + 44));
        if (n) packet.set(outbound.subarray(offset, offset + n), 44);
        packets.push(packet);
        raise(1 << 6);
      },
      stream_event: streamEvent,
    },
  };
  const host = await WebAssembly.instantiate(await hostModule, hostImports);
  const wasi = (hostCore = host.exports);
  hostBytes = new Uint8Array(wasi.memory.buffer);
  const audio = sound
    ? await (
        await import("./sound-device.mjs")
      ).soundDevice(sound, bytes, (data, transfer) => postMessage(data, transfer))
    : null;
  wasi.fb_enable(!!display);
  const graphics = display
    ? (await import("./graphics-device.mjs")).graphicsDevice(
        wasi,
        bytes,
        display,
        () => raise(1 << 5),
        (data) => postMessage(data),
      )
    : null;
  wasi.net_configure(!!nic);
  if (nic) hostBytes.set(nic.mac, wasi.net_mac_buffer());
  wasi.block_configure(BigInt(disk?.size ?? 0), bytes.length);
  const encodedCommand = new TextEncoder().encode(
    cpu === "odin" ? (cmdline ?? "") + " kw.isa=armv8" : cmdline,
  );
  if (wasi.boot_configure(encodedCommand.length, archive.length))
    throw new Error("Kernel command line is too long");
  hostBytes.set(encodedCommand, wasi.boot_arguments());

  const suspended = new Map();
  const dropped = Symbol("completed Linux task");
  dispatch = (data) => {
    if (data.type === "read-frame") {
      const frame = graphics?.capture() ?? null;
      postMessage({ type: "frame-result", request: data.request, frame }, frame ? [frame.data.buffer] : []);
    } else if (data.type === "evdev") graphics?.apply(data);
    else if (data.type === "display-size") graphics?.resize(data.size);
    else if (data.type === "net-receive") {
      nic?.receiveFrame(data.frame);
    } else if (data.type === "net-stats") {
      postMessage({ type: "net-stats", request: data.request, stats: { ...nic?.stats, ...router?.stats } });
    } else if (data.type === "sound-reply") {
      audio?.reply(data);
    } else if (data.type === "mounts-ready") {
      restoredFiles.resolve();
    } else if (data.type === "mount-report") {
      if (data.message) mountReport?.reject(Object.assign(new Error(data.message), { code: data.code }));
      else mountReport?.resolve(data.mounts);
    } else if (data.type === "connect") {
      const id = wasi.vsock_connect(data.port);
      if (id) connecting.set(id, data.request);
      else postMessage({ type: "refused", request: data.request });
    } else if (data.type === "input") {
      consoleInput(data.bytes);
    } else if (data.type === "console-size") {
      consoleSize = ((data.rows << 16) | data.cols) >>> 0;
      raise(1 << 1);
    } else if (data.type === "snapshot-continue") {
      resumeSnapshot?.(0);
      resumeSnapshot = undefined;
    } else if (data.type === "snapshot") {
      if (snapshotRequest || resumeSnapshot) {
        postMessage({
          type: "request-error",
          request: data.request,
          message: "A snapshot is already in progress",
        });
      } else {
        snapshotRequest = data;
        raise((1 << 8) | (data.dropCaches ? 1 << 11 : 0));
      }
    } else if (data.type === "shm") {
      if (!shared) {
        postMessage({
          type: "request-error",
          request: data.request,
          code: "ENODEV",
          message: "kwshm is disabled",
        });
      } else {
        shared.call(data.call).then(
          (result) => {
            postMessage(
              { type: "shm-result", request: data.request, result },
              result instanceof Uint8Array ? [result.buffer] : [],
            );
          },
          (error) =>
            postMessage({
              type: "request-error",
              request: data.request,
              code: error.code,
              message: error.message,
            }),
        );
      }
    } else if (data.type === "cpu-stats" || data.type === "cpu-watch") {
      if (data.type === "cpu-watch" && cpu !== "kwemu") wasi.cpu_watch(BigInt(data.start), BigInt(data.end));
      const stats = { engine: cpu };
      for (const [index, name] of [
        "entries",
        "instructions",
        "syscalls",
        "fallbacks",
        "watched",
        "watchedFallbacks",
        "faults",
        "referenceInstructions",
        "bulkInstructions",
        "compiledInstructions",
        "compiledModules",
      ].entries()) {
        stats[name] = cpu === "kwemu" ? 0 : Number(wasi.cpu_stat(index));
      }
      if (cpuProfile && cpu !== "kwemu") {
        const bins = new Uint32Array(wasi.memory.buffer, wasi.cpu_profile_buffer(), 4096 * 2);
        stats.fallbackOpcodes = [];
        for (let i = 0; i < bins.length; i += 2) {
          if (bins[i])
            stats.fallbackOpcodes.push({
              count: bins[i],
              example: bins[i + 1].toString(16).padStart(8, "0"),
            });
        }
        stats.fallbackOpcodes.sort((a, b) => b.count - a.count);
        const samples = new Uint32Array(wasi.memory.buffer, wasi.cpu_loop_samples(), 1024 * 36);
        stats.hotLoops = [];
        for (let i = 0; i < samples.length; i += 36)
          if (samples[i + 1])
            stats.hotLoops.push({
              count: samples[i + 1],
              words: Array.from(samples.slice(i + 4, i + 4 + samples[i + 2]), (w) =>
                w.toString(16).padStart(8, "0"),
              ),
            });
        stats.hotLoops.sort((a, b) => b.count * b.words.length - a.count * a.words.length);
        stats.hotLoops.length = Math.min(30, stats.hotLoops.length);
      }
      postMessage({ type: "cpu-stats", request: data.request, stats });
    } else if (data.type === "jit-stats") {
      postMessage({ type: "jit-stats", request: data.request, stats: engine.stats() });
    } else if (data.type === "listen") {
      if (!wasi.vsock_listen(data.port, data.on))
        failed(new Error("Invalid or duplicate vsock listener " + data.port));
    }
  };
  const ns = () => BigInt(Math.round(monotonic() * 1e6));
  const realtime = () => BigInt(Date.now()) * 1000000n;
  // A posted task yields to input without nesting a zero-delay browser timer.
  const channel = new MessageChannel();
  const yields = [];
  channel.port1.onmessage = () => yields.shift()?.(0);
  const yieldTask = () =>
    new Promise((resolve) => {
      yields.push(resolve);
      channel.port2.postMessage(0);
    });
  const clockWord =
    typeof SharedArrayBuffer === "function" && typeof Atomics.waitAsync === "function"
      ? new Int32Array(new SharedArrayBuffer(4))
      : null;
  const poll = (input, output, count, amount) => {
    if (!count) return 28;
    const start = ns(),
      wall = realtime();
    const events = () => wasi.poll_events(input, output, count, amount, start, wall, ns(), realtime());
    const wait = events();
    if (wait === 0n || packets.length) return 0;
    return new Promise((resolve) => {
      let timer;
      const finish = () => {
        if (wake !== finish) return;
        wake = undefined;
        clearTimeout(timer);
        events();
        resolve(0);
      };
      wake = finish;
      if (wait < 0n) return; // Wait for a device interrupt.
      const ms = Math.min(2147483647, Number(wait) / 1e6);
      if (clockWord && ms > 0 && ms < 4) {
        const pending = Atomics.waitAsync(clockWord, 0, 0, ms);
        if (pending.async) pending.value.then(finish);
        else finish();
      } else {
        timer = setTimeout(finish, Math.ceil(ms));
      }
    });
  };
  const wasiImports = {
    ...wasi,
    clock_time_get(id, precision, p) {
      if (id > 3) return 28;
      view.setBigUint64(p, id === 0 ? realtime() : ns(), true);
      return 0;
    },
    random_get(p, n) {
      for (let i = 0; i < n; i += 65536)
        crypto.getRandomValues(bytes.subarray(p + i, p + Math.min(i + 65536, n)));
      return 0;
    },
    poll_oneoff: new WebAssembly.Suspending(poll),
    sched_yield: new WebAssembly.Suspending(yieldTask),
    proc_exit: new WebAssembly.Suspending((code) => {
      postMessage({ type: "halt", code });
      return new Promise(() => {});
    }),
  };
  const drop = (task) => {
    suspended.get(task)?.reject(dropped);
    suspended.delete(task);
  };
  const onTrap = (error) => {
    if (error !== dropped) failed(error);
  };
  async function snapshotPoint(result, blocker, bitmap, bits) {
    const pending = snapshotRequest;
    if (!pending) return -16;
    snapshotRequest = undefined;
    try {
      if (result)
        throw Object.assign(
          new Error("Guest could not park all tasks: " + result + " " + stringAt(blocker, 64)),
          { code: result === -16 ? "EBUSY" : undefined },
        );
      if (shared?.busy)
        throw Object.assign(new Error("A shared-memory request is still in flight"), { code: "EBUSY" });
      if (wasi.block_busy())
        throw Object.assign(new Error("A guest disk request is still in flight"), { code: "EBUSY" });
      if (packets.length || [...streams.values()].some((stream) => stream.write))
        throw Object.assign(new Error("A VSOCK transfer is still in flight"), { code: "EBUSY" });
      if (nic?.busy || router?.busy)
        throw Object.assign(new Error("Network traffic is still in flight"), { code: "EBUSY" });
      let mounts;
      if (pending.withMounts) {
        mountReport = Promise.withResolvers();
        postMessage({ type: "mount-state" });
        try {
          mounts = await mountReport.promise;
        } finally {
          mountReport = undefined;
        }
        for (const m of mounts?.mounts ?? []) {
          const { id, localPort, remotePort } = m.export.conn;
          if (!streams.has(id) || !wasi.vsock_parked(id))
            throw Object.assign(new Error("Host filesystem stream has data in flight"), { code: "EBUSY" });
          m.export.conn = { localPort, remotePort };
          for (const [index, key] of creditFields.entries())
            m.export.conn[key] = wasi.vsock_counter(id, index) >>> 0;
        }
      }
      snapshotMemory = new Uint8Array(bytes.length);
      const freeBytes = Number(wasi.snapshot_copy(bytes.length, BigInt(bitmap), BigInt(bits)));
      if (freeBytes < 0) throw new Error("Invalid free page bitmap");
      const snapshot = {
        version: 1,
        fingerprint,
        cpus: 1,
        memory64: false,
        memory: snapshotMemory,
        freeBytes,
        monotonicMs: monotonic(),
        consoleSize,
        input: savedInput(),
        disks: disk ? [disk.snapshotState()] : [],
        devices: {
          vsock: mounts ? { ...socketConfig, mounts } : (socketConfig ?? null),
          ...(shared ? { shm: shared.save() } : {}),
          ...audio?.save(),
          ...graphics?.save(),
          ...(nic ? { network: { mac: [...nic.mac], ...router?.save() } } : {}),
        },
        ...(pending.ttys?.length ? { ttys: pending.ttys } : {}),
      };
      if (pending.format === "bytes") {
        const { encodeSnapshot } = await import("./snapshot.mjs");
        const data = encodeSnapshot(snapshot);
        postMessage({ type: "snapshot", request: pending.request, snapshot: data }, [data.buffer]);
      } else postMessage({ type: "snapshot", request: pending.request, snapshot }, [snapshotMemory.buffer]);
      if (pending.hold)
        return new Promise((resolve) => {
          resumeSnapshot = resolve;
        });
      if (pending.stop) return new Promise(() => {});
      return 0;
    } catch (error) {
      postMessage({
        type: "request-error",
        request: pending.request,
        message: String(error),
        code: error.code,
      });
      return result ? 0 : -16;
    } finally {
      snapshotMemory = undefined;
    }
  }
  const hostAbi = {
    wasm_switch_to: new WebAssembly.Suspending((prev, next, fresh, dead) => {
      const parked = dead
        ? Promise.reject(dropped)
        : new Promise((resolve, reject) => suspended.set(prev, { resolve, reject }));
      if (fresh) {
        drop(next);
        queueMicrotask(() => fork(prev, next).catch(onTrap));
      } else {
        const task = suspended.get(next);
        if (!task) throw new Error("Unknown suspended Linux task " + next);
        suspended.delete(next);
        task.resolve(prev);
      }
      return parked;
    }),
    wasm_snapshot_point: new WebAssembly.Suspending(snapshotPoint),
    wasm_dump_stacktrace(p, capacity) {
      const trace = new TextEncoder().encode(new Error().stack || "");
      const len = Math.min(trace.length, Number(capacity) - 1);
      if (len >= 0) {
        bytes.set(trace.subarray(0, len), Number(p));
        bytes[Number(p) + len] = 0;
      }
    },
    wasm_driver_console_size: () => consoleSize,
    wasm_driver_vsock_init(cid, maxPacket) {
      const result = wasi.vsock_init(cid, maxPacket);
      if (!result) {
        socketConfig = { guestCid: cid, rxMax: maxPacket };
        postMessage({ type: "vsock", cid, maxPacket });
      }
      return result;
    },
    wasm_driver_vsock_send: (header, ptr, n) => wasi.vsock_receive(Number(header), Number(ptr), n),
    wasm_driver_vsock_rx_len: () => packets[0]?.length ?? 0,
    wasm_driver_vsock_recv(ptr, max) {
      const packet = packets.shift();
      if (!packet) return 0;
      if (ptr) bytes.set(packet.subarray(0, max), Number(ptr));
      return packet.length;
    },
    wasm_driver_vsock_keep: (guest, host) => wasi.vsock_keep(guest, host),
    kw_host_jit_caps: wasi.jit_caps,
    kw_host_jit_compile: (p, n, slot, flags) => wasi.jit_compile(BigInt(p), BigInt(n), slot, flags),
    kw_host_jit_free: wasi.jit_free,
    // These device probes have signed 64-bit results in the pinned guest ABI.
    wasm_driver_fb_init: wasi.fb_init,
    wasm_driver_sound_init: () => -19n,
    ...audio?.abi,
    wasm_driver_camera_init: () => -19n,
    wasm_driver_input_init: wasi.input_init,
    ...graphics?.abi,
    wasm_driver_virtio_init: () => 0,
    wasm_driver_serial_init: () => -19,
    ...(shared?.imports ?? { wasm_driver_shm_init: () => -19 }),
    wasm_driver_bt_init: () => -19,
    wasm_driver_usb_init: () => -19,
    wasm_driver_block_info: (dev, ptr) => wasi.block_info(dev, BigInt(ptr)),
    wasm_driver_block_submit: (ptr) => wasi.block_submit(BigInt(ptr)),
    wasm_driver_block_reap: wasi.block_reap,
    wasm_driver_net_init: (p) => {
      const result = wasi.net_init(BigInt(p));
      if (result === 0n) postMessage({ type: "net-ready" });
      return result;
    },
    wasm_driver_net_send: (p, n) => wasi.net_send(BigInt(p), BigInt(n)),
    wasm_driver_net_rx_len: wasi.net_rx_len,
    wasm_driver_net_recv: (p, n) => wasi.net_recv(BigInt(p), BigInt(n)),
  };
  // Nonexistent devices have no working data path. Fail clearly if a new kernel calls one.
  for (const { module, name } of WebAssembly.Module.imports(kernel)) {
    if (module === "unkernel" && !(name in hostAbi))
      hostAbi[name] = () => {
        throw new Error("Unsupported Linux host call: " + name);
      };
  }
  const linux = (
    await WebAssembly.instantiate(kernel, {
      env: { memory },
      wasi_snapshot_preview1: wasiImports,
      unkernel: hostAbi,
    })
  ).exports;
  if (cpu === "kwemu" && linux.madobe_cpu_slot && !linux.madobe_reference_cpu)
    throw new Error("This kernel image requires cpu=odin");
  engine.configure(wasi, linux.__indirect_function_table, jit);
  if (cpu !== "kwemu") {
    if (linux.kw_abi_version?.() !== 4 || !(linux.madobe_cpu_slot instanceof WebAssembly.Global))
      throw new Error("The Odin CPU needs a Madobe CPU-enabled ABI v4 kernel");
    if (cpu === "odin" && linux.madobe_reference_cpu)
      throw new Error("The independent Odin CPU needs its own kernel image");
    if (cpu === "hybrid" && (!linux.madobe_reference_cpu || !linux.madobe_code_store))
      throw new Error("Missing kwemu interoperation entries");
    wasi.cpu_configure(cpuQuantum);
    wasi.cpu_independent(cpu === "odin");
    wasi.cpu_profile(!!cpuProfile);
    wasi.cpu_loops_enable(!!cpuJit);
    linux.__indirect_function_table.set(linux.madobe_cpu_slot.value, wasi.cpu_run);
  }
  irq = Number(linux.wasm_host_irqs.value);
  if (Number(linux._end.value) + 32 * 1048576 + archive.length > bytes.length)
    throw new Error("Guest image exceeds its memory budget");
  fingerprint = stringAt(linux.linux_banner.value, 512).trim() + (cpu === "odin" ? " [Odin A64]" : "");
  let waitingForMounts = false;
  if (restore) {
    if (
      restore.version !== 1 ||
      restore.fingerprint !== fingerprint ||
      restore.memory64 ||
      (restore.cpus ?? 1) !== 1
    )
      throw new Error("Snapshot belongs to a different kernel build or CPU configuration");
    const devices = restore.devices ?? {};
    if (
      !Object.hasOwn(devices, "vsock") ||
      Object.hasOwn(devices, "shm") !== !!shared ||
      Object.keys(devices).some(
        (key) =>
          key !== "vsock" &&
          key !== "shm" &&
          key !== "network" &&
          key !== "display" &&
          key !== "input" &&
          key !== "sound" &&
          key !== "soundIn",
      )
    )
      throw new Error("Snapshot requires unsupported devices or host filesystem mounts");
    if (
      Object.hasOwn(devices, "network") !== !!nic ||
      (nic && (devices.network?.mac?.length !== 6 || nic.mac.some((v, i) => v !== devices.network.mac[i])))
    )
      throw new Error("Snapshot network device or MAC address changed");
    if (
      Object.hasOwn(devices, "sound") !== !!sound?.play ||
      Object.hasOwn(devices, "soundIn") !== !!sound?.capture
    )
      throw new Error("Snapshot requires the same Linux sound devices");
    if (!!devices.display !== !!graphics || !!devices.input !== !!graphics)
      throw new Error("Snapshot requires the same Linux display and input devices");
    if (devices.network?.wisp && !router) throw new Error("Snapshot requires a Wisp gateway");
    router?.restore(devices.network?.wisp);
    if (nic) postMessage({ type: "net-ready" });
    if (!Number.isFinite(restore.monotonicMs) || !(restore.input instanceof Uint8Array))
      throw new Error("Invalid snapshot clock or console input");
    if (packed) packed.copyMemory(bytes, Number(linux._end.value));
    else bytes.set(restore.memory);

    view.setUint32(irq, 0, true);
    graphics?.restore(devices);
    audio?.restore(devices);
    clockOffset = restore.monotonicMs - performance.now();
    consoleSize = restore.consoleSize >>> 0;
    if (devices.vsock && hostAbi.wasm_driver_vsock_init(devices.vsock.guestCid, devices.vsock.rxMax))
      throw new Error("Invalid VSOCK device in snapshot");
    for (const mount of devices.vsock?.mounts?.mounts ?? []) {
      const conn = mount.export.conn;
      const fields = ["localPort", "remotePort", ...creditFields].map((k) => conn[k]);
      if (
        !fields.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff) ||
        !wasi.vsock_adopt(...fields)
      )
        throw new Error("Invalid VSOCK stream for the saved 9P mount");
      waitingForMounts = true;
    }
    if (devices.shm) shared.restore(devices.shm);
    consoleInput(restore.input);
    packed = restore = undefined;
  }
  const fork = WebAssembly.promising(linux.ret_from_fork);
  postMessage({ type: "start" });
  if (waitingForMounts) await restoredFiles.promise;
  await WebAssembly.promising(resuming ? linux.kw_resume : linux._start)().catch(onTrap);
}
