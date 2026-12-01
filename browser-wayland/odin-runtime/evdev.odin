// Linux kwinput consumes 12-byte device/type/code/value events. Each group
// ends with SYN_REPORT. Keep space for releasing held keys on focus loss.
package linux_host
Event :: struct {
	device, kind, code, pad: u16,
	value:                   i32,
}
EVENT_CAP :: 4096
events: [EVENT_CAP]Event
event_head, event_count, held_count, input_mask: u32
pressed: [3][768]bool
absolute := [2]i32{-1, -1}
@(export)
input_init :: proc "c" () -> i64 {return 0 if fb_enabled else -19}
enqueue :: proc "contextless" (dev, kind, code: u32, value: i32) {
	events[(event_head + event_count) % EVENT_CAP] = {u16(dev), u16(kind), u16(code), 0, value}
	event_count += 1
}
@(export)
input_read :: proc "c" (addr, capacity: u64) -> i64 {
	n := min(u64(event_count), capacity)
	if !in_ram(addr, n * size_of(Event)) do return -22
	first := min(u32(n), EVENT_CAP - event_head)
	if first > 0 do copy_to_guest(u32(addr), u32(uintptr(&events[event_head])), first * size_of(Event))
	if n > u64(first) do copy_to_guest(u32(addr) + first * size_of(Event), u32(uintptr(&events[0])), (u32(n) - first) * size_of(Event))
	event_head = (event_head + u32(n)) % EVENT_CAP; event_count -= u32(n)
	return i64(n)
}
@(export)
input_key :: proc "c" (dev, code: u32, down: bool) -> bool {
	if dev >= 3 || code >= 768 do return false
	if pressed[dev][code] == down do return false
	if down && ((input_mask & (1 << dev)) == 0 || event_count + 2 * held_count + 4 > EVENT_CAP) do return false
	pressed[dev][code] = down
	if down {held_count += 1} else {held_count -= 1}
	enqueue(dev, 1, code, i32(down)); enqueue(dev, 0, 0, 0)
	return true
}
release_device :: proc "contextless" (dev: u32) {
	for held, code in pressed[dev] {if held do input_key(dev, u32(code), false)}
}
@(export)
input_mask_set :: proc "c" (mask: u32) {
	closed := input_mask &~ mask
	input_mask = mask & 7
	for dev in u32(0) ..< 3 {if closed & (1 << dev) != 0 do release_device(dev)}
	if closed & 4 != 0 do absolute = {-1, -1}
}
@(export)
input_release :: proc "c" () {for d in u32(0) ..< 3 {release_device(d)}}
@(export)
input_motion :: proc "c" (dev: u32, x, y: i32) -> bool {
	if (dev != 1 && dev != 2) || input_mask & (1 << dev) == 0 || event_count + 2 * held_count + 3 > EVENT_CAP do return false
	if dev == 2 {
		if x < 0 || x > 32767 || y < 0 || y > 32767 do return false
		if x == absolute[0] && y == absolute[1] do return true
		if x != absolute[0] do enqueue(dev, 3, 0, x)
		if y != absolute[1] do enqueue(dev, 3, 1, y)
		absolute = {x, y}
	} else {
		if x == 0 && y == 0 do return true
		if x != 0 do enqueue(dev, 2, 0, x)
		if y != 0 do enqueue(dev, 2, 1, y)
	}
	enqueue(dev, 0, 0, 0); return true
}
@(export)
input_wheel :: proc "c" (dev: u32, delta: i32) -> bool {
	if (dev != 1 && dev != 2) || input_mask & (1 << dev) == 0 || event_count + 2 * held_count + 2 > EVENT_CAP do return false
	if delta != 0 {enqueue(dev, 2, 8, delta); enqueue(dev, 0, 0, 0)}
	return true
}
@(export)
input_count :: proc "c" () -> u32 {return event_count}
@(export)
input_held :: proc "c" (dev, code: u32) -> bool {return(
		dev < 3 &&
		code < 768 &&
		pressed[dev][code] \
	)}
@(export)
input_event :: proc "c" (index: u32) -> rawptr {
	if index >= event_count do return nil
	return &events[(event_head + index) % EVENT_CAP]
}
@(export)
input_restore_event :: proc "c" (dev, kind, code: u32, value: i32) -> bool {
	if dev >= 3 || kind > 65535 || code > 65535 || event_count >= EVENT_CAP do return false
	enqueue(dev, kind, code, value); return true
}
@(export)
input_restore_key :: proc "c" (dev, code: u32) -> bool {
	if dev >= 3 || code >= 768 || pressed[dev][code] || event_count + 2 * held_count + 2 > EVENT_CAP do return false
	pressed[dev][code] = true; held_count += 1; return true
}
