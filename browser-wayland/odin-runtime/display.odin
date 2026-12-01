// kwfb keeps its XRGB8888 scanout in Linux RAM. Convert bounded strips to
// canvas RGBA without exposing a live view of mutable guest memory.
package linux_host
fb_pixels: [16384]u32
fb_enabled: bool
@(export)
fb_enable :: proc "c" (enabled: bool) {fb_enabled = enabled}
@(export)
fb_init :: proc "c" () -> i64 {return 0 if fb_enabled else -19}
@(export)
fb_validate :: proc "c" (addr: u64, width, height, stride, format: u32) -> bool {
	return(
		fb_enabled &&
		addr != 0 &&
		addr % 4 == 0 &&
		width > 0 &&
		height > 0 &&
		format == 0x34325258 &&
		u64(stride) >= u64(width) * 4 &&
		in_ram(addr, u64(stride) * u64(height)) \
	)
}
@(export)
fb_scratch :: proc "c" () -> rawptr {return &fb_pixels[0]}
@(export)
fb_to_rgba :: proc "c" (count: u32) {
	if count > len(fb_pixels) do return
	for &x in fb_pixels[:count] {x = 0xff000000 | ((x & 255) << 16) | (x & 0xff00) | ((x >> 16) & 255)}
}
