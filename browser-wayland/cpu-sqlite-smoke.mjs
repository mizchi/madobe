// Run an unmodified Alpine application and carry its ext4 database across CPUs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const layer = execFileSync(
  "python3",
  [fileURLToPath(new URL("./cpu-tests/sqlite_image.py", import.meta.url))],
  { maxBuffer: 8 * 1024 * 1024 },
);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  if (process.env.VERBOSE) page.on("console", (m) => console.log(m.text()));
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const result = await page.evaluate(
    async ({ base, layer, profile }) => {
      const url = (name) => new URL(name, base);
      const odin = await import(url("odin-runtime/runtime.mjs"));
      const upstream = await import(url("node_modules/unkernel/dist/web.mjs"));
      const { openGuestDisk } = await import(url("guest-disk.js"));
      const { guestBootImage } = await import(url("guest-agent.js"));
      const root = await guestBootImage(url("guest.cpio.gz"), "odin");
      const extra = Uint8Array.fromBase64(layer);
      const initrd = new Uint8Array(root.initrd.length + extra.length);
      initrd.set(root.initrd);
      initrd.set(extra, root.initrd.length);
      const output = [];
      for (const [stage, cpu] of ["kwemu", "odin", "kwemu"].entries()) {
        const volume = await openGuestDisk("sqlite-cpu", base);
        const options = {
          kernel: url(cpu === "odin" ? "guest-kernel-odin.wasm.gz" : "guest-kernel.wasm.gz"),
          cpu,
          cpuProfile: profile,
          disks: volume.disks,
          worker: true,
          cpus: 1,
          memoryMiB: 96,
          memoryFallbackMiB: [],
        };
        let vm;
        let transactionPid;
        const exec = async (cmd, args) => {
          const r = await vm.exec(cmd, args, { signal: AbortSignal.timeout(30000) });
          if (r.exitCode !== 0) throw new Error(cmd + " " + JSON.stringify(r));
          return r.stdout.trim();
        };
        try {
          vm = await (cpu === "odin" ? odin : upstream).createKernel({
            ...options,
            initrd,
            cmdline: root.cmdline,
          });
          await exec("sh", ["-ec", "mkdir -p /data; mount -t ext4 /dev/wda /data"]);
          const sql = (query) =>
            exec("/opt/wayland/lib/ld-musl-aarch64.so.1", [
              "--library-path",
              "/opt/wayland/lib",
              "/opt/wayland/bin/sqlite3",
              "-batch",
              "-bail",
              "/data/shop.db",
              query,
            ]);
          if (stage === 0)
            await sql(`
          PRAGMA journal_mode=WAL;
          CREATE TABLE item(id INTEGER PRIMARY KEY, label TEXT, amount INTEGER);
          WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2048)
            INSERT INTO item SELECT i,printf('品物-%04d',i),i*3 FROM n;
          CREATE INDEX item_label ON item(label);
        `);
          if (stage === 1) {
            // Leave the writer blocked on a FIFO with a real open WAL
            // transaction. Its connection, locks and uncommitted pages must
            // survive rebuilding the Worker. A second connection sees the old sum.
            await exec("sh", [
              "-ec",
              `
              mkfifo /tmp/sql-input
              setsid sh -c 'exec 3<>/tmp/sql-input; echo $$ >/tmp/sql-pid; exec /opt/wayland/lib/ld-musl-aarch64.so.1 --library-path /opt/wayland/lib /opt/wayland/bin/sqlite3 -batch -bail /data/shop.db <&3' </dev/null >/tmp/sql-log 2>&1 &
              cat >/tmp/sql-input <<'SQL'
BEGIN IMMEDIATE;
UPDATE item SET amount=amount+7 WHERE id%8=0;
SAVEPOINT probe;
DELETE FROM item WHERE id<=8;
ROLLBACK TO probe;
RELEASE probe;
.once /tmp/sql-ready
SELECT sum(amount) FROM item;
SQL
              for i in $(seq 1 300); do test -s /tmp/sql-ready && break; sleep 0.01; done
              test "$(cat /tmp/sql-ready)" = 6296320
            `,
            ]);
            transactionPid = await exec("cat", ["/tmp/sql-pid"]);
            if ((await sql("SELECT sum(amount) FROM item;")) !== "6294528")
              throw new Error("Exposed uncommitted data");
            const snapshot = await vm.snapshot({ format: "bytes", stop: true });
            vm = await odin.createKernel({ ...options, restore: snapshot });
            if ((await sql("SELECT sum(amount) FROM item;")) !== "6294528")
              throw new Error("Lost transaction isolation on restore");
            await exec("sh", [
              "-ec",
              `
              pid=$(cat /tmp/sql-pid)
              test "$pid" = "$1" && kill -0 "$pid"
              printf 'COMMIT;\n.quit\n' >/tmp/sql-input
              for i in $(seq 1 300); do test -d "/proc/$pid" || exit 0; sleep 0.01; done
              cat /tmp/sql-log; exit 1
            `,
              "sh",
              transactionPid,
            ]);
          }
          const report = await sql(
            "PRAGMA integrity_check; SELECT count(*),sum(amount),min(label),max(label) FROM item; SELECT json_extract(json_object('価格',amount),'$.価格') FROM item WHERE label='品物-0024';",
          );
          output.push({ cpu, report, transactionPid, stats: cpu === "odin" ? await vm.cpuStats() : null });
          await exec("sh", ["-ec", "sync; umount /data"]);
        } finally {
          try {
            await vm?.stop();
          } finally {
            await volume.release();
          }
        }
      }
      return output;
    },
    { base: base.href, layer: layer.toString("base64"), profile: !!process.env.VERBOSE },
  );
  assert.equal(result[0].report, "ok\n2048|6294528|品物-0001|品物-2048\n72");
  assert.equal(result[1].report, "ok\n2048|6296320|品物-0001|品物-2048\n79");
  assert.equal(result[2].report, result[1].report);
  assert.match(result[1].transactionPid, /^[1-9][0-9]*$/);
  assert.ok(result[1].stats.instructions > 0);
  assert.equal(result[1].stats.referenceInstructions, 0);
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
