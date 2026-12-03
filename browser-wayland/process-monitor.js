import { text as tr } from "./guest-locale.js";

// Field 3 starts after the final ") ", because the process name can contain spaces and parentheses.
const fields = String.raw`
  fields=${'$'}{row##*) }
  [ "$row" != "$fields" ] || exit 4
  set -- $fields
  [ "$#" -ge 22 ] || exit 4
`;

export function processMonitor(getVm, signal) {
  const pending = new Set();
  function run(args, options) {
    const task = getVm().exec("/bin/sh", args, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    pending.add(task);
    const done = () => pending.delete(task);
    void task.then(done, done);
    return task;
  }
  return {
    wait: () => Promise.allSettled([...pending]),
    async sample() {
      const result = await run(["-ec", String.raw`
        IFS= read -r cpu </proc/stat
        printf '%s\n' "$cpu"
        for file in /proc/[0-9]*/stat; do
          [ "$file" != "/proc/$$/stat" ] || continue
          if IFS= read -r row 2>/dev/null < "$file"; then printf '%s\n' "$row"; fi
        done
      `], { maxBuffer: 512 * 1024 });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      const [cpu, ...lines] = result.stdout.split("\n");
      // The guest counters already occur in user and nice.
      const total = cpu.trim().split(/\s+/).slice(1, 9).reduce((sum, value) => sum + Number(value), 0);
      const processes = lines.flatMap(line => {
        const stat = /^(\d+) \((.*)\) (.+)$/.exec(line);
        if (!stat) return [];
        const [, pid, name, rest] = stat;
        const f = rest.split(" ");
        const start = f[19], ticks = Number(f[11]) + Number(f[12]), rssKiB = Math.max(0, Number(f[21]) * 4);
        const kernelThread = Number(f[6]) & 0x00200000; // Linux PF_KTHREAD
        if (f[0] === "Z" || kernelThread || !/^\d+$/.test(start) || !Number.isFinite(ticks + rssKiB)) return [];
        return [{ pid: Number(pid), name, start, ticks, rssKiB, terminable: Number(pid) > 1 && !["wlandr", "kwbox", "kwtty"].includes(name) }];
      });
      processes.sort((a, b) => a.pid - b.pid);
      return { total, processes };
    },
    async terminate({ pid, start }) {
      if (!Number.isSafeInteger(pid) || pid <= 1 || !/^\d+$/.test(start)) throw new Error(tr("プロセスを確認してください。", "Check the process."));
      const result = await run(["-ec", String.raw`
        pid=$1 expected=$2
        IFS= read -r row 2>/dev/null < "/proc/$pid/stat" || exit 4
      ` + fields + String.raw`
        name=${'$'}{row#* (}
        name=${'$'}{name%") $fields"}
        case "$name" in wlandr|kwbox|kwtty) exit 5 ;; esac
        [ "$(($7 & 2097152))" = 0 ] || exit 5
        [ "${'$'}{20}" = "$expected" ] && [ "$1" != Z ] || exit 4
        kill -TERM "$pid"
      `, "madobe-process", String(pid), start]);
      if (result.exitCode !== 0) throw new Error(result.stderr || (result.exitCode === 5
        ? tr("システムプロセスは終了できません。", "This system process is protected.")
        : tr("プロセスはすでに終了しています。", "The process no longer exists.")));
    },
  };
}
