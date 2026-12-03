import { text as tr } from "./guest-locale.js";
// A narrow filesystem interface for the desktop's Files app.
const limit = 128 * 1024;
const transferLimit = 16 * 1024 * 1024;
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
    throw Object.assign(new Error(tr("ファイル名またはフォルダー名を確認してください。", "Check the file or folder name.")), { code: "invalid_name" });
  }
}

export async function launchGuestApp(vm, id, config = "", path = "") {
  if (!/^madobe-(?:terminal-[0-9]+|editor-[0-9a-f-]+)$/.test(id)) throw new Error("Invalid app id");
  const result = await vm.exec("/bin/sh", ["-ec", String.raw`
    umask 077
    cd /opt/wayland/run
    if [ -n "$3" ]; then
      grep -q madobe-editor- /opt/wayland/init || exit 78
      printf '%s' "$3" > "$1.path"
    fi
    printf '%s' "$2" > "$1.ini"
    /bin/busybox timeout 5 /bin/sh -ec '
      pipe=madobe-launch
      until [ -p "$pipe" ]; do /bin/busybox sleep .03; done
      printf "%s\n" "$1" > "$pipe"
    ' sh "$1"
  `, "madobe-launch", id, config, path]);
  if (result.exitCode === 78) throw new Error(tr("Linux を再起動してエディターを起動してください。", "Restart Linux to open the editor."));
  if (result.exitCode !== 0) throw new Error(result.stderr || tr("Linux アプリの起動要求が届きませんでした。", "Could not start the Linux application."));
}

export function documentFiles(disk, getVm, signal, terminalConfig = () => "") {
  async function run(directory, script, args = [], input, maxBuffer = 512 * 1024, conflict = "conflict") {
    checkPath(directory, true);
    const result = await getVm().exec("/bin/sh", ["-ec", setup + "\n" + script, "madobe-files", directory === "/" ? "" : directory, ...args], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      input, maxBuffer, encoding: "buffer",
    });
    if (result.exitCode === 3) {
      const message = conflict === "already_exists" ? tr("同じ名前のファイルまたはフォルダーがすでにあります。", "A file or folder by that name already exists.") : tr("ディスク上のファイルが変更されています。現在の編集内容は保持しています。", "The file changed on disk. Your edits are still available.");
      throw Object.assign(new Error(message), { code: conflict });
    }
    if (result.exitCode === 4) throw Object.assign(new Error(tr("ディスク上にファイルまたはフォルダーが見つかりません。", "The file or folder was not found.")), { code: "not_found" });
    if (result.exitCode !== 0) throw new Error(tr("ディスク操作に失敗しました　", "Disk operation failed. ") + new TextDecoder().decode(result.stderr).trim());
    return new Uint8Array(result.stdout);
  }

  function within(path) {
    checkPath(path);
    const split = path.lastIndexOf("/");
    return [path.slice(0, split) || "/", "./" + path.slice(split + 1)];
  }

  async function saveBytes(path, bytes, expected) {
    const [dir, name] = within(path);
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
  }

  async function readBytes(path, maxSize) {
    const [dir, name] = within(path);
    return run(dir, '[ -f "$2" ] && [ ! -L "$2" ] || exit 4; head -c "$3" -- "$2"', [name, String(maxSize + 1)], undefined, maxSize + 1);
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
      const bytes = await readBytes(path, limit);
      if (bytes.length > limit) throw Object.assign(new Error(tr("編集できるテキストは 128 KiB までです。", "Text editing is limited to 128 KiB.")), { code: "text_too_large" });
      const invalidText = () => Object.assign(new Error(tr("UTF-8 テキストを選んでください。", "Choose a UTF-8 text file.")), { code: "not_text" });
      let value;
      try { value = decoder.decode(bytes); } catch { throw invalidText(); }
      if (value.includes("\0")) throw invalidText();
      return { value, version: await revision(bytes) };
    },
    async importFile(path, file) {
      if (file.size > transferLimit) throw Object.assign(new Error(tr("16 MiB までのファイルを選んでください。", "Choose a file up to 16 MiB.")), { code: "transfer_too_large" });
      await saveBytes(path, new Uint8Array(await file.arrayBuffer()), "");
    },
    async exportFile(path) {
      const bytes = await readBytes(path, transferLimit);
      if (bytes.length > transferLimit) throw Object.assign(new Error(tr("書き出せるファイルは 16 MiB までです。", "File export is limited to 16 MiB.")), { code: "transfer_too_large" });
      return new Blob([bytes], { type: "application/octet-stream" });
    },
    async openInLinux(path) {
      // vi opens regular UTF-8 files from the mounted volume.
      await this.read(path);
      await launchGuestApp(getVm(), "madobe-editor-" + crypto.randomUUID(), terminalConfig(), "/data" + path);
    },
    async write(path, value, expected) {
      const bytes = text.encode(value);
      if (bytes.length > limit) throw new Error(tr("編集できるテキストは 128 KiB までです。", "Text editing is limited to 128 KiB."));
      if (value.includes("\0") || (expected !== "" && !/^[a-f0-9]{64}$/.test(expected))) throw new Error(tr("保存内容を確認してください。", "Check the data to save."));
      await saveBytes(path, bytes, expected);
      return revision(bytes);
    },
  };
}
