// WASI preview 1 calls used by the Linux boot image. Addresses passed to guest
// imports refer to Linux memory, separate from this host module's linear memory.
package linux_host

foreign import guest "guest"
foreign guest {
	get_u8 :: proc "c" (addr: u32) -> u32 ---
	get_u32 :: proc "c" (addr: u32) -> u32 ---
	put_u8 :: proc "c" (addr, value: u32) ---
	put_u32 :: proc "c" (addr, value: u32) ---
	copy_to_guest :: proc "c" (dest, source, size: u32) ---
	copy_boot_asset :: proc "c" (dest, offset, size: u32) ---
	console_available :: proc "c" () -> u32 ---
	read_console :: proc "c" (dest, size: u32) -> u32 ---
	write_console :: proc "c" (fd, ptr, size: u32) ---
}

BADF :: 8
INVAL :: 28
NOENT :: 44
ROFS :: 69
cmdline: [2048]u8
cmdline_len: u32
initrd_size: u32
File :: struct { opened: bool, offset: u32 }
files: [16]File

@(export)
boot_arguments :: proc "c" () -> rawptr { return &cmdline[0] }

@(export)
boot_configure :: proc "c" (command_size, archive_size: u32) -> u32 {
	if command_size >= len(cmdline) do return INVAL
	cmdline_len, initrd_size = command_size, archive_size
	cmdline[command_size] = 0
	return 0
}

@(export)
args_sizes_get :: proc "c" (argc, bytes: u32) -> u32 {
	put_u32(argc, 2)
	put_u32(bytes, 8 + cmdline_len + 1)
	return 0
}

@(export)
args_get :: proc "c" (argv, buf: u32) -> u32 {
	name := "vmlinux\x00"
	put_u32(argv, buf)
	put_u32(argv+4, buf+8)
	copy_to_guest(buf, u32(uintptr(raw_data(name))), 8)
	copy_to_guest(buf+8, u32(uintptr(&cmdline[0])), cmdline_len+1)
	return 0
}

@(export)
fd_prestat_get :: proc "c" (fd, buf: u32) -> u32 {
	if fd != 3 do return BADF
	put_u32(buf, 0)
	put_u32(buf+4, 1)
	return 0
}

@(export)
fd_prestat_dir_name :: proc "c" (fd, path, capacity: u32) -> u32 {
    if fd != 3 do return BADF
    if capacity < 1 do return 37 // NAMETOOLONG
    put_u8(path, '/')
    return 0
}

@(export)
path_open :: proc "c" (dir, dir_flags, path, size, flags: u32, rights, inheriting: u64, fd_flags, result: u32) -> u32 {
	if dir != 3 do return BADF
	if flags & 9 != 0 do return ROFS
	start := path
	end := path + size
	for start < end && get_u8(start) == '/' { start += 1 }
	name := "initrd"
	if end-start != u32(len(name)) do return NOENT
	for c, i in transmute([]u8)name {
		if get_u8(start+u32(i)) != u32(c) do return NOENT
	}
	if flags & 2 != 0 do return 54
	for &f, i in files {
		if f.opened do continue
		f = {opened=true}
		put_u32(result, u32(i)+4)
		return 0
	}
	return 33 // MFILE
}

@(export)
fd_close :: proc "c" (fd: u32) -> u32 {
	if fd < 4 || fd-4 >= len(files) || !files[fd-4].opened do return BADF
	files[fd-4] = {}
	return 0
}

@(export)
fd_filestat_get :: proc "c" (fd, buf: u32) -> u32 {
	if fd >= 4 && (fd-4 >= len(files) || !files[fd-4].opened) do return BADF
	for i in 0..<16 { put_u32(buf+u32(i)*4, 0) }
	kind: u32 = 2
	if fd == 3 {
		kind = 3
	} else if fd >= 4 {
		kind = 4
		put_u32(buf+32, initrd_size)
	}
	put_u8(buf+16, kind)
	put_u32(buf+24, 1)
	return 0
}

@(export)
fd_read :: proc "c" (fd, vec, count, result: u32) -> u32 {
	if fd == 0 {
		total: u32
		for i in 0..<count {
			size := get_u32(vec+i*8+4)
			n := read_console(get_u32(vec+i*8), size)
			total += n
			if n < size do break
		}
		put_u32(result, total)
		return 6 if total == 0 && count != 0 else 0 // EAGAIN on an empty console
	}
	if fd < 4 || fd-4 >= len(files) || !files[fd-4].opened do return BADF
	f := &files[fd-4]
	total: u32
	for i in 0..<count {
		dest := get_u32(vec+i*8)
		size := get_u32(vec+i*8+4)
		n := min(size, initrd_size-f.offset)
		copy_boot_asset(dest, f.offset, n)
		f.offset += n
		total += n
		if n < size do break
	}
	put_u32(result, total)
	return 0
}

@(export)
fd_write :: proc "c" (fd, vec, count, result: u32) -> u32 {
	if fd != 1 && fd != 2 do return BADF
	total: u32
	for i in 0..<count {
		ptr := get_u32(vec+i*8)
		size := get_u32(vec+i*8+4)
		write_console(fd, ptr, size)
		total += size
	}
	put_u32(result, total)
	return 0
}

read_u64 :: proc "contextless" (p: u32) -> u64 {
	return u64(get_u32(p)) | (u64(get_u32(p+4)) << 32)
}
write_u64 :: proc "contextless" (p: u32, value: u64) {
	put_u32(p, u32(value))
	put_u32(p+4, u32(value >> 32))
}

// WASI subscriptions are 48 bytes and events are 32 bytes. Return the next
// clock delay in ns, -1 for input only, or 0 when an event was emitted.
@(export)
poll_events :: proc "c" (input, output, count, nready: u32, start_mono, start_real, mono, real: u64) -> i64 {
	delay: i64 = -1
	events: u32
	for i in 0..<count {
		sub := input + i*48
		kind := get_u8(sub+8)
		fd_or_clock := get_u32(sub+16)
		error, available: u32
		switch kind {
		case 0:
			now := real if fd_or_clock == 0 else mono
			start := start_real if fd_or_clock == 0 else start_mono
			deadline := read_u64(sub+24)
			if get_u8(sub+40) & 1 == 0 do deadline += start
			if now < deadline {
				wait := i64(min(deadline-now, u64(max(i64))))
				if delay < 0 || wait < delay do delay = wait
				continue
			}
		case 1:
			if fd_or_clock == 0 {
				available = console_available()
				if available == 0 do continue
			} else if fd_or_clock >= 4 && fd_or_clock-4 < len(files) && files[fd_or_clock-4].opened {
				available = initrd_size-files[fd_or_clock-4].offset
			} else {
				error = BADF
			}
		case 2:
			if fd_or_clock != 1 && fd_or_clock != 2 do error = BADF
		case:
			error = INVAL
		}
		event := output + events*32
		for j in 0..<8 { put_u32(event+u32(j)*4, 0) }
		write_u64(event, read_u64(sub))
		put_u32(event+8, error | (kind << 16))
		put_u32(event+16, available)
		events += 1
	}
	put_u32(nready, events)
	return 0 if events > 0 else delay
}
