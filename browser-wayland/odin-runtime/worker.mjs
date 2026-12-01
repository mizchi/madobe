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
async function boot({ kernel, archive, cmdline, memoryMiB, jit, disks }) {
  const pages = memoryMiB * 16;
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const bytes = new Uint8Array(memory.buffer);
  const view = new DataView(memory.buffer);
  const engine = jitEngine(memory);
  let hostBytes, hostCore, irq, wake, outbound;
  const packets = [],
    streams = new Map(),
    connecting = new Map();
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
    if (event === 1 || event === 2) {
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
      postMessage({ type: "stream", local, remote, request: connecting.get(id), port: port2 }, [port2]);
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
  const disk = disks?.length
    ? await (
        await import("./disk.mjs")
      ).openDisk(disks[0], bytes, (req, status) => hostCore.block_complete(req, status))
    : null;
  const absent = () => {
    throw new Error("No Linux block device mounted");
  };
  const hostImports = {
    block_store: {
      ...(disk?.imports ?? { disk_begin: absent, disk_piece: absent, disk_submit: absent }),
      raise_disk_irq() {
        view.setUint32(irq, view.getUint32(irq, true) | (1 << 3), true);
        wake?.();
      },
    },
    jit_engine: engine.imports,
    guest: {
      get_u8: (p) => view.getUint8(p),
      get_u32: (p) => view.getUint32(p, true),
      put_u8: (p, value) => view.setUint8(p, value),
      put_u32: (p, value) => view.setUint32(p, value, true),
      copy_to_guest: (p, src, n) => bytes.set(hostBytes.subarray(src, src + n), p),
      copy_boot_asset: (p, offset, n) => bytes.set(archive.subarray(offset, offset + n), p),
      write_console: (fd, p, n) =>
        postMessage({ type: "console", fd, text: new TextDecoder().decode(bytes.subarray(p, p + n)) }),
    },
    transport: {
      queue_packet(header, offset, n) {
        const packet = new Uint8Array(44 + n);
        packet.set(hostBytes.subarray(header, header + 44));
        if (n) packet.set(outbound.subarray(offset, offset + n), 44);
        packets.push(packet);
        view.setUint32(irq, view.getUint32(irq, true) | (1 << 6), true);
        wake?.();
      },
      stream_event: streamEvent,
    },
  };
  const { instance: host } = await WebAssembly.instantiateStreaming(
    fetch(new URL("host.wasm", import.meta.url)),
    hostImports,
  );
  const wasi = (hostCore = host.exports);
  hostBytes = new Uint8Array(wasi.memory.buffer);
  wasi.block_configure(BigInt(disk?.size ?? 0), bytes.length);
  const encodedCommand = new TextEncoder().encode(cmdline);
  if (wasi.boot_configure(encodedCommand.length, archive.length))
    throw new Error("Kernel command line is too long");
  hostBytes.set(encodedCommand, wasi.boot_arguments());

  const suspended = new Map();
  const dropped = Symbol("completed Linux task");
  dispatch = (data) => {
    if (data.type === "connect") {
      const id = wasi.vsock_connect(data.port);
      if (id) connecting.set(id, data.request);
      else postMessage({ type: "refused", request: data.request });
    } else if (data.type === "jit-stats") {
      postMessage({ type: "jit-stats", request: data.request, stats: engine.stats() });
    } else if (data.type === "listen") {
      if (!wasi.vsock_listen(data.port, data.on))
        failed(new Error("Invalid or duplicate vsock listener " + data.port));
    }
  };
  const ns = () => BigInt(Math.round(performance.now() * 1e6));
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
    wasm_snapshot_point: () => 0,
    wasm_dump_stacktrace(p, capacity) {
      const trace = new TextEncoder().encode(new Error().stack || "");
      const len = Math.min(trace.length, Number(capacity) - 1);
      if (len >= 0) {
        bytes.set(trace.subarray(0, len), Number(p));
        bytes[Number(p) + len] = 0;
      }
    },
    wasm_driver_console_size: () => 0,
    wasm_driver_vsock_init(cid, maxPacket) {
      const result = wasi.vsock_init(cid, maxPacket);
      if (!result) postMessage({ type: "vsock", cid, maxPacket });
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
    wasm_driver_vsock_keep: () => 0,
    kw_host_jit_caps: wasi.jit_caps,
    kw_host_jit_compile: (p, n, slot, flags) => wasi.jit_compile(BigInt(p), BigInt(n), slot, flags),
    kw_host_jit_free: wasi.jit_free,
    // These device probes have signed 64-bit results in the pinned guest ABI.
    wasm_driver_fb_init: () => -19n,
    wasm_driver_sound_init: () => -19n,
    wasm_driver_camera_init: () => -19n,
    wasm_driver_input_init: () => -19n,
    wasm_driver_virtio_init: () => 0,
    wasm_driver_serial_init: () => -19,
    wasm_driver_shm_init: () => -19,
    wasm_driver_bt_init: () => -19,
    wasm_driver_usb_init: () => -19,
    wasm_driver_block_info: (dev, ptr) => wasi.block_info(dev, BigInt(ptr)),
    wasm_driver_block_submit: (ptr) => wasi.block_submit(BigInt(ptr)),
    wasm_driver_block_reap: wasi.block_reap,
    wasm_driver_net_init: () => -19n,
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
  engine.configure(wasi, linux.__indirect_function_table, jit);
  irq = Number(linux.wasm_host_irqs.value);
  if (Number(linux._end.value) + 32 * 1048576 + archive.length > bytes.length)
    throw new Error("Guest image exceeds its memory budget");
  const fork = WebAssembly.promising(linux.ret_from_fork);
  postMessage({ type: "start" });
  await WebAssembly.promising(linux._start)().catch(onTrap);
}
