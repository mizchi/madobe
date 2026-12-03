package counter

// The C bridge translates gui-app's generated WIT types at the language boundary.
foreign import bridge "counter_bridge"
foreign bridge {
	publish_counter :: proc "c" (count: u32, focused: bool) ---
}

count: u32

@(export)
start_counter :: proc "c" () {
	publish_counter(count, false)
}

@(export)
act_on_counter :: proc "c" (increment: bool) {
	if increment && count < max(u32) {
		count += 1
	}
	publish_counter(count, true)
}
