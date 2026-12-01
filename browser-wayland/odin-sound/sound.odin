// Linux kwsnd PCM state and guest memory boundary. Sound DMA runs on the
// guest clock. The browser transport never blocks the kernel's timer.
package kwsnd
import "core:math"

foreign import bridge "audio"
foreign bridge {
	state_event :: proc "c" (direction, event, rate, channels, format: u32) ---
	play_frames :: proc "c" (address, bytes, frames: u32) -> u32 ---
	capture_frames :: proc "c" (out: rawptr, capacity: u32) -> u32 ---
	copy_capture :: proc "c" (address: u32, source: rawptr, bytes: u32) ---
}
Stream :: struct {
	open, playing:                       bool,
	rate, channels, format, frame_bytes: u32,
}
streams: [2]Stream
has_play, has_capture: bool
preferred, ram_size: u32
samples: [2048]f32
encoded: [8192]u8
@(export)
configure :: proc "c" (play, capture: bool, rate, ram: u32) {
	has_play, has_capture, preferred, ram_size = play, capture, rate, ram
}
@(export)
sound_init :: proc "c" () -> i64 {
	if !has_play && !has_capture do return -19
	return i64(preferred | (u32(1 << 30) if has_capture else 0))
}
@(export)
sound_event :: proc "c" (direction, event, rate, channels, format: u32) {
	if direction > 1 || event > 4 || (direction == 1 && !has_capture) do return
	s := &streams[direction]
	kind := event
	switch event {
	case 0:
		s^ = {}
	case 1:
		s^ = {
			open = true,
		}
	case 2:
		if (format != 1 && format != 2) || channels < 1 || channels > 2 || rate == 0 do return
		s^ = {
			open        = true,
			rate        = rate,
			channels    = channels,
			format      = format,
			frame_bytes = channels * format,
		}
	case 3:
		s.open, s.playing = true, true
	case 4:
		s.open, s.playing = true, false; if rate == 1 do kind = 5
	}
	state_event(direction, kind, s.rate, s.channels, s.format)
}
valid :: proc "contextless" (address, count: u64) -> bool {return(
		count > 0 &&
		address < u64(ram_size) &&
		count <= u64(ram_size) - address \
	)}
@(export)
sound_write :: proc "c" (address, count: u64) -> i64 {
	s := streams[0]
	if s.frame_bytes == 0 || !valid(address, count) do return 0
	frames := u32(count) / s.frame_bytes
	if frames == 0 do return 0
	return i64(play_frames(u32(address), frames * s.frame_bytes, frames))
}
@(export)
sound_read :: proc "c" (address, count: u64) -> i64 {
	s := streams[1]
	if !s.playing || s.frame_bytes == 0 || !valid(address, count) do return 0
	want := u32(count) / s.frame_bytes
	transferred: u32
	for transferred < want {
		batch := min(want - transferred, u32(len(samples)))
		got := min(batch, capture_frames(&samples[0], batch))
		for i in u32(0) ..< got {
			v := samples[i]
			if math.is_nan(v) do v = 0
			v = clamp(v, -1, 1)
			// The wire format rounds ties toward positive infinity.
			sample := clamp(i32(math.floor(f64(v) * 32768 + 0.5)), -32768, 32767)
			if s.format == 1 do sample = clamp(i32(math.floor(f64(v) * 128 + 0.5)) + 128, 0, 255)
			for ch in u32(0) ..< s.channels {
				off := (i * s.channels + ch) * s.format
				encoded[off] = u8(sample)
				if s.format == 2 do encoded[off + 1] = u8(sample >> 8)
			}
		}
		if got > 0 do copy_capture(u32(address) + transferred * s.frame_bytes, &encoded[0], got * s.frame_bytes)
		transferred += got
		if got < batch do break
	}
	return i64(transferred * s.frame_bytes)
}
