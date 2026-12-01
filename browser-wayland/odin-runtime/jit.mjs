// WebAssembly functions and table entries are browser objects. Keep the
// original entry so kwemu can return a released slot to the interpreter.
export function jitEngine(memory) {
  let table;
  let host;
  let lastError;
  let compileMs = 0;
  const installed = new Map();
  const collected = new FinalizationRegistry(() => host.jit_collected());
  const imports = {
    install_block(offset, size, slot, flags) {
      const started = performance.now();
      try {
        const stub = table.get(slot);
        if (typeof stub !== "function") return 0;
        const module = new WebAssembly.Module(new Uint8Array(memory.buffer, offset, size));
        const { f } = new WebAssembly.Instance(module, { env: { memory, table } }).exports;
        if (typeof f !== "function") return 0;
        // The warm flag guarantees that a null CPU returns without running guest code.
        if (flags & 1) f(0n, 0n, 0n, 0n);
        const previous = installed.get(slot);
        table.set(slot, f);
        installed.set(slot, { stub: previous?.stub ?? stub, compiled: f });
        collected.register(f, slot);
        return previous ? 2 : 1;
      } catch (error) {
        lastError = String(error);
        return 0;
      } finally {
        compileMs += performance.now() - started;
      }
    },
    restore_stub(slot) {
      const previous = installed.get(slot);
      if (!previous) return false;
      table.set(slot, previous.stub);
      installed.delete(slot);
      return true;
    },
  };
  return {
    imports,
    configure(exports, kernelTable, enabled) {
      host = exports;
      table = kernelTable;
      // () -> v128 { v128.const 0 } tests support in this engine.
      const simd = WebAssembly.validate(
        Uint8Array.of(
          0,
          97,
          115,
          109,
          1,
          0,
          0,
          0,
          1,
          5,
          1,
          96,
          0,
          1,
          123,
          3,
          2,
          1,
          0,
          10,
          22,
          1,
          20,
          0,
          253,
          12,
          ...new Uint8Array(16),
          11,
        ),
      );
      host.jit_configure(memory.buffer.byteLength, enabled && table ? table.length : 0, simd);
    },
    stats() {
      const fields = ["compiled", "freed", "live", "peakLive", "refused", "failed", "collected"];
      const view = new DataView(host.memory.buffer, host.jit_stats());
      return {
        enabled: Boolean(host.jit_caps()),
        ...Object.fromEntries(fields.map((name, i) => [name, view.getUint32(i * 4, true)])),
        compileMs,
        lastError,
      };
    },
  };
}
