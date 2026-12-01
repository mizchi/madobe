// A 9P2000.L connection. Linux supplies fids, request tags and a negotiated
// message size. The storage callbacks own inodes and file data across mounts.
package p9

foreign import fs "fs"
foreign fs {
	save_fid :: proc "c" (id, inode, flags, opened: u32) ---
	attach :: proc "c" (name: rawptr, size: u32) -> i32 ---
	lookup :: proc "c" (dir: u32, name: rawptr, size: u32) -> i32 ---
	create :: proc "c" (dir: u32, name: rawptr, size, mode, gid: u32) -> i32 ---
	open_file :: proc "c" (inode, flags: u32) -> i32 ---
	read_file :: proc "c" (inode: u32, offset: u64, dest: rawptr, size: u32) -> i32 ---
	write_file :: proc "c" (inode: u32, offset: u64, src: rawptr, size, append: u32) -> i32 ---
	stat :: proc "c" (inode: u32, info: ^Stat) -> i32 ---
	set_attr :: proc "c" (inode, valid, mode, uid, gid: u32, size, atime, mtime: u64) -> i32 ---
	entry :: proc "c" (dir, index: u32, name: rawptr, size: ^u32) -> i32 ---
	rename_at :: proc "c" (dir: u32, name: rawptr, size, target: u32, dest: rawptr, dest_size: u32) -> i32 ---
	unlink_at :: proc "c" (dir: u32, name: rawptr, size, flags: u32) -> i32 ---
	fs_stat :: proc "c" (field: u32) -> u64 ---
	retain :: proc "c" (inode: u32, delta: i32) ---
}
Stat :: struct {
	size, atime, mtime, ctime:      u64,
	mode, uid, gid, links, version: u32,
}
#assert(offset_of(Stat, mode) == 32)
LIMIT :: 131072
input, output: [LIMIT]u8
msize := u32(LIMIT)
negotiated: bool
Reader :: struct {
	pos, limit: u32,
	err:        bool,
}
Writer :: struct {
	pos, limit: u32,
	err:        bool,
}

@(export)
p9_input :: proc "c" () -> rawptr {return &input[0]}
@(export)
p9_output :: proc "c" () -> rawptr {return &output[0]}
get :: proc "contextless" (r: ^Reader, n: u32) -> u64 {
	if n > r.limit - r.pos {r.err = true; return 0}
	x: u64
	for i in 0 ..< n {x |= u64(input[r.pos + i]) << (8 * i)}
	r.pos += n
	return x
}
field :: proc "contextless" (r: ^Reader) -> []u8 {
	n := u32(get(r, 2))
	if n > r.limit - r.pos {r.err = true; return nil}
	r.pos += n
	return input[r.pos - n:r.pos]
}
put :: proc "contextless" (w: ^Writer, x: u64, n: u32) {
	if n > w.limit - w.pos {w.err = true; return}
	for i in 0 ..< n {output[w.pos + i] = u8(x >> (8 * i))}
	w.pos += n
}
put_string :: proc "contextless" (w: ^Writer, s: []u8) {
	put(w, u64(len(s)), 2)
	if u32(len(s)) > w.limit - w.pos {w.err = true; return}
	copy(output[w.pos:], s)
	w.pos += u32(len(s))
}

Fid :: struct {
	id, inode, flags:      u32,
	used, deleted, opened: bool,
}
fids: [4096]Fid

// Linear probing keeps Linux's sparse 32-bit fids independent of the number
// of files in the tree. Tombstones preserve colliding lookup chains.
fid_slot :: proc "contextless" (id: u32, insert: bool) -> ^Fid {
	start := (id * 2654435761) & 4095
	free: ^Fid
	for offset in u32(0) ..< 4096 {
		f := &fids[(start + offset) & 4095]
		if f.used {if f.id == id do return f; continue}
		if free == nil do free = f
		if !f.deleted do break
	}
	return free if insert else nil
}
fid :: proc "contextless" (id: u32) -> ^Fid {return fid_slot(id, false)}
drop :: proc "contextless" (f: ^Fid) {
	if f.inode != 0 do retain(f.inode, -1)
	f^ = {
		deleted = true,
	}
}
bind_fid :: proc "contextless" (id, inode: u32) -> i32 {
	f := fid_slot(id, true)
	if f == nil do return -24
	if f.used do return -17
	f^ = {
		id    = id,
		inode = inode,
		used  = true,
	}
	if inode != 0 do retain(inode, 1)
	return 0
}
@(export)
p9_reset :: proc "c" () {
	for &f in fids {if f.used do drop(&f); f = {}}
	negotiated = false
	msize = LIMIT
}
@(export)
p9_visit :: proc "c" () -> u32 {
	for f in fids {
		if f.used do save_fid(f.id, f.inode, f.flags, u32(f.opened))
	}
	return msize
}
@(export)
p9_resume :: proc "c" (limit: u32) -> bool {
	if limit < 256 || limit > LIMIT do return false
	msize, negotiated = limit, true
	return true
}
@(export)
p9_restore_fid :: proc "c" (id, inode, flags, opened: u32) -> bool {
	if bind_fid(id, inode) != 0 do return false
	f := fid(id)
	f.flags, f.opened = flags, opened != 0
	return true
}
kind :: proc "contextless" (info: Stat) -> u32 {return (info.mode >> 12) & 15}
qid :: proc "contextless" (w: ^Writer, node: u32, info: Stat) {
	t := kind(info)
	put(w, 128 if t == 4 else 2 if t == 10 else 0, 1)
	put(w, u64(info.version), 4)
	put(w, u64(node), 8)
}
node_qid :: proc "contextless" (w: ^Writer, node: i32) -> i32 {
	if node < 0 do return node
	info: Stat
	if e := stat(u32(node), &info); e < 0 do return e
	qid(w, u32(node), info)
	return 0
}
complete :: proc "contextless" (r: ^Reader) -> bool {return !r.err && r.pos == r.limit}

// Return a negative Linux errno or append the reply body.
answer :: proc "contextless" (op: u32, r: ^Reader, w: ^Writer) -> i32 {
	if op == 100 { 	// Tversion also resets an existing connection
		limit := u32(get(r, 4)); version := field(r)
		if !complete(r) || limit < 256 do return -71
		p9_reset()
		msize = min(limit, LIMIT)
		negotiated = string(version) == "9P2000.L"
		put(w, u64(msize), 4)
		put_string(w, transmute([]u8)(string("9P2000.L" if negotiated else "unknown")))
		return 0
	}
	if !negotiated do return -71
	if op == 108 {_ = get(r, 2); return 0 if complete(r) else -71}
	if op == 102 do return -95
	id := u32(get(r, 4))
	if op == 104 { 	// attach(fid, afid, uname, aname, n_uname)
		_ = get(r, 4); _ = field(r); name := field(r); _ = get(r, 4)
		if !complete(r) do return -71
		if fid(id) != nil do return -17
		node := attach(raw_data(name), u32(len(name)))
		if e := node_qid(w, node); e < 0 do return e
		return bind_fid(id, u32(node))
	}
	f := fid(id)
	if f == nil do return -9
	node := f.inode
	if node == 0 && op != 120 do return -116
	switch op {
	case 110:
		// Twalk; zero names clones a fid
		dest := u32(get(r, 4)); count := u32(get(r, 2))
		if count > 16 || r.err do return -22
		names: [16][]u8
		for i in 0 ..< count {names[i] = field(r)}
		if !complete(r) do return -71
		if dest != id && fid(dest) != nil do return -17
		if f.opened && count > 0 do return -16
		at := node; done := u32(0)
		header := w.pos
		put(w, 0, 2)
		for name in names[:count] {
			found := lookup(at, raw_data(name), u32(len(name)))
			if found < 0 {
				if done == 0 do return found
				break
			}
			at = u32(found)
			if e := node_qid(w, found); e < 0 do return e
			done += 1
		}
		output[header] = u8(done)
		if done != count do return 0
		if dest != id do return bind_fid(dest, at)
		retain(at, 1); retain(f.inode, -1); f.inode = at
	case 12:
		// Tlopen
		flags := u32(get(r, 4))
		if !complete(r) do return -71
		if f.opened do return -16
		if e := open_file(node, flags); e < 0 do return e
		f.flags, f.opened = flags, true
		if e := node_qid(w, i32(node)); e < 0 do return e
		put(w, 0, 4)
	case 14, 72:
		// Tlcreate / Tmkdir
		name := field(r)
		flags: u32
		if op == 14 do flags = u32(get(r, 4))
		mode, gid := u32(get(r, 4)), u32(get(r, 4))
		if !complete(r) do return -71
		if op == 14 && f.opened do return -16
		mode = (mode & 0o7777) | (0o040000 if op == 72 else 0o100000)
		n := create(node, raw_data(name), u32(len(name)), mode, gid)
		if e := node_qid(w, n); e < 0 do return e
		if op == 14 {
			retain(u32(n), 1); retain(f.inode, -1)
			f.inode, f.flags, f.opened = u32(n), flags, true
			put(w, 0, 4)
		}
	case 116, 118:
		// pread / pwrite
		offset := get(r, 8); count := u32(get(r, 4))
		if r.err || !f.opened do return -9
		if op == 116 {
			if !complete(r) do return -71
			if (f.flags & 3) == 1 do return -9
			n := read_file(node, offset, &output[11], min(count, w.limit - 11))
			if n < 0 do return n
			put(w, u64(n), 4); w.pos += u32(n)
		} else {
			if (f.flags & 3) == 0 do return -9
			if r.limit - r.pos != count do return -71
			start := raw_data(input[r.pos:r.limit])
			n := write_file(node, offset, start, count, u32(f.flags & 0o2000 != 0))
			if n < 0 do return n
			put(w, u64(n), 4)
		}
	case 24:
		// Linux struct p9_stat_dotl
		_ = get(r, 8)
		if !complete(r) do return -71
		info: Stat
		if e := stat(node, &info); e < 0 do return e
		put(w, 0x7ff, 8); qid(w, node, info)
		for v in ([3]u32{info.mode, info.uid, info.gid}) {put(w, u64(v), 4)}
		for v in ([5]u64{u64(info.links), 0, info.size, 4096, (info.size + 511) / 512}) {put(w, v, 8)}
		for v in ([3]u64{info.atime, info.mtime, info.ctime}) {put(w, v, 8); put(w, 0, 8)}
		for _ in 0 ..< 4 {put(w, 0, 8)}
	case 26:
		valid, mode, uid, gid := u32(get(r, 4)), u32(get(r, 4)), u32(get(r, 4)), u32(get(r, 4))
		size, atime := get(r, 8), get(r, 8); _ = get(r, 8); mtime := get(r, 8); _ = get(r, 8)
		if !complete(r) do return -71
		return set_attr(node, valid, mode, uid, gid, size, atime, mtime)
	case 40:
		// stable directory cookies refer to the next child
		offset := get(r, 8); count := u32(get(r, 4))
		if !complete(r) do return -71
		if offset > u64(max(u32)) do return -22
		used := u32(0); index := u32(offset); name: [256]u8
		header := w.pos; put(w, 0, 4)
		for {
			n: u32
			child := entry(node, index, &name[0], &n)
			if child < 0 do return child
			if child == 0 do break
			if n > 255 do return -36
			length := 24 + n
			if length > min(count - used, w.limit - w.pos) do break
			info: Stat
			if e := stat(u32(child), &info); e < 0 do return e
			qid(
				w,
				u32(child),
				info,
			); put(w, u64(index) + 1, 8); put(w, u64(kind(info)), 1); put_string(w, name[:n])
			index += 1; used += length
		}
		for i in u32(0) ..< 4 {output[header + i] = u8(used >> (8 * i))}
	case 74:
		// renameat
		old := field(r); to := fid(u32(get(r, 4))); new_name := field(r)
		if !complete(r) do return -71
		if to == nil do return -9
		return rename_at(
			node,
			raw_data(old),
			u32(len(old)),
			to.inode,
			raw_data(new_name),
			u32(len(new_name)),
		)
	case 76:
		// unlinkat
		name := field(r); flags := u32(get(r, 4))
		if !complete(r) do return -71
		return unlink_at(node, raw_data(name), u32(len(name)), flags)
	case 120:
		if !complete(r) do return -71
		drop(f)
	case 50:
		_ = get(r, 4)
		if !complete(r) do return -71
	case 8:
		// statfs; storage is a growable in-memory filesystem
		if !complete(r) do return -71
		put(w, 0x01021994, 4); put(w, 4096, 4)
		for i in 0 ..< 6 {put(w, fs_stat(u32(i)), 8)}
		put(w, 255, 4)
	case:
		return -95
	}
	return 0
}

@(export)
p9_dispatch :: proc "c" (n: u32) -> u32 {
	if n < 7 || n > msize do return 0
	r := Reader {
		limit = n,
	}
	if get(&r, 4) != u64(n) do return 0
	op, tag := u32(get(&r, 1)), get(&r, 2)
	w := Writer {
		pos   = 7,
		limit = msize,
	}
	result := answer(op, &r, &w)
	if w.err do result = -90
	if result < 0 {w.pos = 7; op = 6; put(&w, u64(-result), 4)}
	length := w.pos
	w.pos = 0; put(&w, u64(length), 4); put(&w, u64(op) + 1, 1); put(&w, tag, 2)
	return length
}
