const tools = {
  node: { marker: "bin/node", command: "node", version: "24.22.2" },
  moonbit: { marker: "moonc.js", command: "moonc", version: "0.10.19+97801ee1b" },
};
const installScript = String.raw`
  root=/opt/wayland/root/.madobe-tools
  destination="$root/$1"
  if [ -f "$destination/$2" ]; then exit 0; fi
  umask 077
  mkdir -p "$root"
  work=$(mktemp -d "$root/.install-XXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  tar -xzf - -C "$work"
  [ -f "$work/$2" ]
  mv -T -- "$work" "$destination"
`;

export function guestTools(vm, signal) {
  const loading = new Map();
  function load(name) {
    if (!Object.hasOwn(tools, name)) throw new Error("Available tools: node, moonbit");
    const tool = tools[name];
    let task = loading.get(name);
    if (!task) {
      task = (async () => {
        if (name === "moonbit") await load("node");
        const args = [name, tool.marker];
        const existing = await vm.exec("/bin/sh", ["-c", 'test -f "/opt/wayland/root/.madobe-tools/$1/$2"', "madobe-tools", ...args], { signal });
        if (existing.exitCode !== 0) {
          if (vm.memoryMiB < 256) throw new Error("Select 256 MiB or more in Linux startup settings, then restart Linux.");
          const response = await fetch(new URL("tools/" + name + ".tar.gz", import.meta.url), { signal });
          if (!response.ok) throw new Error("Tool archive unavailable. Run npm run prepare:tools before starting the desktop server.");
          const archive = new Uint8Array(await response.arrayBuffer());
          const result = await vm.exec("/bin/sh", ["-ec", installScript, "madobe-tools", ...args], { input: archive, signal });
          if (result.exitCode !== 0) throw new Error(result.stderr || "Could not install " + name);
        }
        return { tool: name, command: tool.command, version: tool.version };
      })();
      loading.set(name, task);
      const done = () => loading.delete(name);
      void task.then(done, done);
    }
    return task;
  }
  return { load };
}
