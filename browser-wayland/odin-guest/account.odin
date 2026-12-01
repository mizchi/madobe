// Resolve session identities against the guest's own passwd and group files.
// Each forked service owns these buffers until its child has entered execve.
package guest_agent

import "core:sys/linux"
import "core:strings"

Account :: struct {
	name, home, shell: cstring,
	uid: linux.Uid,
	gid, tty_gid: linux.Gid,
	groups: [256]linux.Gid,
	group_count: int,
}

Line_Reader :: struct {
	fd: linux.Fd,
	size, pos: int,
	buffer: [4096]u8,
	line: [16384]u8,
}

next_line :: proc "contextless" (r: ^Line_Reader) -> (string, bool) {
	n := 0
	for {
		if r.pos == r.size {
			count, err := linux.read(r.fd,r.buffer[:])
			if err == .EINTR do continue
			if err != nil do return "", false
			if count == 0 { return string(r.line[:n]), true }
			r.size, r.pos = count, 0
		}
		b := r.buffer[r.pos]
		r.pos += 1
		if b == '\n' {
			if n == 0 do continue
			return string(r.line[:n]), true
		}
		if n == len(r.line) do return "",false
		r.line[n] = b
		n += 1
	}
}

field :: proc "contextless" (rest: ^string, delimiter: u8) -> string {
	s := rest^
	if i := strings.index_byte(s,delimiter); i >= 0 {
		rest^ = s[i+1:]
		return s[:i]
	}
	rest^ = ""
	return s
}

decimal_id :: proc "contextless" (s: string) -> (u32,bool) {
	if len(s) == 0 do return 0,false
	n: u64
	for b in transmute([]u8)s {
		if b < '0' || b > '9' do return 0,false
		n = n*10 + u64(b-'0')
		if n >= 0xffff_ffff do return 0,false
	}
	return u32(n),true
}

load_account :: proc "contextless" (cmd: ^Command) -> string {
	spec := "root" if cmd.user == nil else string(cmd.user)
	uid, by_uid := decimal_id(spec)
	a := &cmd.account
	a^ = {name="root", home="/", shell="/bin/sh"}
	found := spec == "" || spec == "root" || spec == "0"
	fd, err := linux.open("/etc/passwd", {.CLOEXEC})
	if err != nil && err != .ENOENT do return "cannot read /etc/passwd"
	if err == nil {
		defer linux.close(fd)
		reader := Line_Reader{fd=fd}
		for {
			line, ok := next_line(&reader)
			if !ok do return "invalid passwd record"
			if line == "" do break
			name := field(&line,':')
			field(&line,':')
			user_id, valid_uid := decimal_id(field(&line,':'))
			group_id, valid_gid := decimal_id(field(&line,':'))
			field(&line,':')
			home, shell := field(&line,':'), line
			if !valid_uid || !valid_gid || name == "" do continue
			if spec == "" {
				if name != "user" && user_id != 0 do continue
			} else if (by_uid && uid != user_id) || (!by_uid && spec != name) {
				continue
			}
			a.uid, a.gid = linux.Uid(user_id),linux.Gid(group_id)
			a.name = stash(cmd,"",name)
			a.home = stash(cmd,"",home if home != "" else "/")
			a.shell = stash(cmd,"",shell if shell != "" else "/bin/sh")
			if a.name == nil || a.home == nil || a.shell == nil do return "account entry too large"
			found = true
			if spec != "" || name == "user" do break
		}
	}
	if !found do return "no such guest user"
	a.tty_gid, a.groups[0], a.group_count = a.gid, a.gid, 1
	fd, err = linux.open("/etc/group", {.CLOEXEC})
	if err != nil && err != .ENOENT do return "cannot read /etc/group"
	if err == nil {
		defer linux.close(fd)
		reader := Line_Reader{fd=fd}
		for {
			line, ok := next_line(&reader)
			if !ok do return "invalid group record"
			if line == "" do break
			name := field(&line,':')
			field(&line,':')
			gid, valid := decimal_id(field(&line,':'))
			if !valid do continue
			if name == "tty" do a.tty_gid = linux.Gid(gid)
			for line != "" {
				if field(&line,',') != string(a.name) || linux.Gid(gid) == a.gid do continue
				if a.group_count == len(a.groups) do return "too many supplementary groups"
				a.groups[a.group_count] = linux.Gid(gid)
				a.group_count += 1
				break
			}
		}
	}
	// Explicit environment entries from OPEN override the account defaults.
	for pair in ([5][2]string{{"HOME=",string(a.home)},{"USER=",string(a.name)},{"LOGNAME=",string(a.name)},
	                          {"SHELL=",string(a.shell)},{"PATH=","/bin:/usr/bin:/sbin:/usr/sbin"}}) {
		overridden := false
		for v in cmd.env[:cmd.envc] {
			if env_key(string(v)) == pair[0][:len(pair[0])-1] { overridden=true; break }
		}
		if !overridden {
			entry := stash(cmd,pair[0],pair[1])
			if entry == nil || !set_env(cmd,entry) do return "unable to set account environment"
		}
	}
	if cmd.argc == 0 { cmd.args[0] = a.shell; cmd.argc = 1 }
	return ""
}

become_account :: proc "contextless" (cmd: ^Command, terminal: linux.Fd) -> bool {
	a := &cmd.account
	if terminal >= 0 {
		if linux.fchown(terminal,a.uid,a.tty_gid) != nil ||
		   linux.syscall(linux.SYS_fchmod,terminal,0o620) != 0 { return false }
	}
	return linux.setgroups(a.groups[:a.group_count]) == nil && linux.setgid(a.gid) == nil && linux.setuid(a.uid) == nil
}
