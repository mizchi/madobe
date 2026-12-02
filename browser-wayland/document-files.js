// A narrow filesystem interface for the desktop's Files app.
const limit = 128 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const text = new TextEncoder();
async function revision(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

const setup = String.raw`
  root=/opt/wayland/data
  mountpoint -q "$root" || exit 4
  dir="$root$1"
  cd -P -- "$dir" && [ "$(pwd -P)" = "$dir" ] || exit 4
`;

function checkPath(path, rootAllowed = false) {
  if (rootAllowed && path === "/") return;
  if (typeof path !== "string" || !path.startsWith("/") || text.encode(path).length > 1024 ||
      path.slice(1).split("/").some(name => !name || name === "." || name === ".." ||
        /[\u0000-\u001f\u007f]/u.test(name) || text.encode(name).length > 240)) {
    throw Object.assign(new Error("ファイル名またはフォルダー名を確認してください。"), { code: "invalid_name" });
  }
}

export function documentFiles(disk, getVm, signal) {
  async function run(directory, script, args = [], input, maxBuffer = 512 * 1024, conflict = "conflict") {
    checkPath(directory, true);
    const result = await getVm().exec("/bin/sh", ["-ec", setup + "\n" + script, "madobe-files", directory === "/" ? "" : directory, ...args], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      input, maxBuffer, encoding: "buffer",
    });
    if (result.exitCode === 3) {
      const message = conflict === "already_exists" ? "同じ名前のファイルまたはフォルダーがすでにあります。" : "ディスク上のファイルが変更されています。現在の編集内容は保持しています。";
      throw Object.assign(new Error(message), { code: conflict });
    }
    if (result.exitCode === 4) throw Object.assign(new Error("ディスク上にファイルまたはフォルダーが見つかりません。"), { code: "not_found" });
    if (result.exitCode !== 0) throw new Error("ディスク操作に失敗しました　" + new TextDecoder().decode(result.stderr).trim());
    return new Uint8Array(result.stdout);
  }

  function within(path) {
    checkPath(path);
    const split = path.lastIndexOf("/");
    return [path.slice(0, split) || "/", "./" + path.slice(split + 1)];
  }

  return {
    disk,
    async list(path) {
      const bytes = await run(path, String.raw`
        for name in ./* ./.[!.]* ./..?*; do
          [ ! -L "$name" ] || continue
          if [ -d "$name" ]; then printf 'd%s\0' "$name"
          elif [ -f "$name" ]; then printf 'f%s\0' "$name"; fi
        done
      `);
      return new TextDecoder().decode(bytes).split("\0").filter(Boolean).map(entry => ({
        directory: entry[0] === "d", name: entry.slice(3),
      })).filter(entry => !entry.name.startsWith(".madobe-save-") && !/[\u0000-\u001f\u007f\uFFFD]/u.test(entry.name));
    },
    async mkdir(path) {
      const [dir, name] = within(path);
      await run(dir, 'mkdir -- "$2" || { if [ -e "$2" ] || [ -L "$2" ]; then exit 3; fi; exit 1; }', [name], undefined, undefined, "already_exists");
    },
    async read(path) {
      const [dir, name] = within(path);
      const bytes = await run(dir, '[ -f "$2" ] && [ ! -L "$2" ] || exit 4; head -c 131073 -- "$2"', [name], undefined, limit + 1);
      if (bytes.length > limit) throw new Error("編集できるテキストは 128 KiB までです。");
      let value;
      try { value = decoder.decode(bytes); } catch { throw new Error("UTF-8 テキストを選んでください。"); }
      if (value.includes("\0")) throw new Error("UTF-8 テキストを選んでください。");
      return { value, version: await revision(bytes) };
    },
    async write(path, value, expected) {
      const [dir, name] = within(path);
      const bytes = text.encode(value);
      if (bytes.length > limit) throw new Error("編集できるテキストは 128 KiB までです。");
      if (value.includes("\0") || (expected !== "" && !/^[a-f0-9]{64}$/.test(expected))) throw new Error("保存内容を確認してください。");
      await run(dir, String.raw`
        file=$2
        expected=$3
        temp=$(mktemp ./.madobe-save-XXXXXXXX)
        trap 'rm -f -- "$temp"' EXIT
        cat > "$temp"
        if [ -z "$expected" ]; then
          [ ! -e "$file" ] && [ ! -L "$file" ] || exit 3
          ln -T -- "$temp" "$file" || exit 3
        else
          [ -f "$file" ] && [ ! -L "$file" ] || exit 3
          set -- $(sha256sum < "$file")
          [ "$1" = "$expected" ] || exit 3
          chmod "$(stat -c %a -- "$file")" "$temp"
          mv -fT -- "$temp" "$file"
        fi
      `, [name, expected], bytes, undefined, expected === "" ? "already_exists" : "conflict");
      return revision(bytes);
    },
  };
}
