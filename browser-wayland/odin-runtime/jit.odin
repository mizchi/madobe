// kwemu emits Wasm for hot AArch64 basic blocks. Odin validates each request
// and accounts for its lifetime. Only the browser can install a Wasm function.
package linux_host

foreign import jit_engine "jit_engine"
foreign jit_engine {
	// 1 installs a new slot, 2 replaces one, and 0 leaves the old slot intact.
	install_block :: proc "c" (offset, size, slot, flags: u32) -> u32 ---
	restore_stub :: proc "c" (slot: u32) -> bool ---
}

// The emitter shares one scratch buffer in guest memory. Limit both the size
// of one block and the number of function wrappers awaiting collection.
MAX_BLOCK_BYTES :: 64 * 1024
MAX_COMPILED_BLOCKS :: 2048

Jit_Stats :: struct {
	compiled, freed, live, peak_live, refused, failed, collected: u32,
}
jit_counts: Jit_Stats
jit_ram, jit_table_size, jit_features: u32

@(export)
jit_configure :: proc "c" (bytes, table_size: u32, simd: bool) {
	jit_ram, jit_table_size = bytes, table_size
	if table_size > 0 {
		jit_features = 1 | 2 | 16 // JIT available, memory32, exported function table
		if simd do jit_features |= 32
	}
}

@(export)
jit_caps :: proc "c" () -> u32 { return jit_features }

@(export)
jit_compile :: proc "c" (offset, size: u64, slot, flags: u32) -> i32 {
	if jit_features == 0 || slot == 0 || slot >= jit_table_size || size == 0 ||
	   size > MAX_BLOCK_BYTES || offset >= u64(jit_ram) || size > u64(jit_ram)-offset {
		jit_counts.failed += 1
		return -1
	}
	if jit_counts.compiled-jit_counts.collected >= MAX_COMPILED_BLOCKS {
		jit_counts.refused += 1
		return -1 // kwemu interprets this block.
	}
	switch install_block(u32(offset), u32(size), slot, flags) {
	case 1:
		jit_counts.live += 1
		jit_counts.peak_live = max(jit_counts.peak_live, jit_counts.live)
	case 2:
		jit_counts.freed += 1
	case:
		jit_counts.failed += 1
		return -1
	}
	jit_counts.compiled += 1
	return 0
}

@(export)
jit_free :: proc "c" (slot: u32) {
	if slot != 0 && slot < jit_table_size && restore_stub(slot) {
		jit_counts.live -= 1
		jit_counts.freed += 1
	}
}

@(export)
jit_collected :: proc "c" () { jit_counts.collected += 1 }

@(export)
jit_stats :: proc "c" () -> rawptr { return &jit_counts }
