// This filesystem belongs to the current VM. Browser files enter it only when
// selected, and edited files leave it through an explicit download.
export async function shareFiles(vm, provider, runtime, signal) {
  const root = { "welcome.txt": "Madobe の共有フォルダーです。\n" };
  const tree =
    runtime === "odin"
      ? new (await import("./odin-runtime/memory-fs.mjs")).MemoryTree(root)
      : new provider.MemoryFs(root);
  await vm.mount("/opt/wayland/shared", tree);
  signal.throwIfAborted();
  const panel = document.querySelector("#shared-files");
  const note = panel.querySelector("output");
  const picker = panel.querySelector('input[type="file"]');
  panel.hidden = false;
  picker.addEventListener(
    "change",
    async () => {
      const files = [...picker.files];
      try {
        for (const file of files) {
          const data = new Uint8Array(await file.arrayBuffer());
          signal.throwIfAborted();
          tree.writeFile("/" + file.name, data);
        }
        note.textContent = files.map((file) => "/shared/" + file.name).join("、");
      } catch (error) {
        note.textContent = error.message;
      } finally {
        picker.value = "";
      }
    },
    { signal },
  );
  panel.querySelector("form").addEventListener(
    "submit",
    (event) => {
      event.preventDefault();
      const path = panel.querySelector('input[name="path"]').value;
      try {
        const bytes = tree.readFile(path);
        const link = document.createElement("a");
        const url = URL.createObjectURL(new Blob([bytes]));
        link.href = url;
        link.download = path.split("/").at(-1);
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        note.textContent = "/shared/" + path + " を保存しました";
      } catch (error) {
        note.textContent = "読み込みに失敗しました　" + error.message;
      }
    },
    { signal },
  );
  document.querySelector("#status").dataset.share = "true";
}
