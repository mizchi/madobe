// Ethernet, IP, DHCP, DNS and TCP execute in Odin. fetch() is the browser
// transport for the explicitly configured HTTP hostnames.
const encoder = new TextEncoder(),
  decoder = new TextDecoder("latin1");
const baseIP = 0xc6336400;
export async function createGateway(device, routes = {}, servers = []) {
  const byName = new Map(),
    byIP = new Map(),
    flows = new Map(),
    datagrams = new Map(),
    names = new Map(),
    aliases = new Map();
  let nextAlias = 0,
    relay;
  const stats = {
    httpRequests: 0,
    httpBodyBytes: 0,
    wispConnections: 0,
    wispTcp: 0,
    wispUdp: 0,
    wispTxBytes: 0,
    wispRxBytes: 0,
    wispUdpDropped: 0,
  };
  for (const [raw, value] of Object.entries(routes)) {
    const name = raw.toLowerCase(),
      base = new URL(value);
    if (
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) ||
      byName.has(name) ||
      byName.size >= 254 ||
      !["http:", "https:"].includes(base.protocol) ||
      base.username ||
      base.password
    )
      throw new Error("Invalid browser network route: " + raw);
    base.search = base.hash = "";
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const ip = baseIP + byIP.size + 1;
    byName.set(name, ip);
    byIP.set(ip, { name, base });
  }
  let core,
    timer,
    active = 0;
  const memory = () => new Uint8Array(core.memory.buffer);
  function clear(flow) {
    flow.stream?.close();
    flow.ctl.abort();
    flow.drain?.resolve();
    flows.delete(flow.id);
  }
  async function write(flow, bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      flow.ctl.signal.throwIfAborted();
      const n = Math.min(16384, bytes.length - offset);
      memory().set(bytes.subarray(offset, offset + n), core.gateway_scratch());
      const accepted = core.tcp_write(flow.id, n);
      if (accepted < 0) throw new Error("Guest closed its TCP stream");
      offset += accepted;
      if (accepted < n) {
        flow.drain = Promise.withResolvers();
        await flow.drain.promise;
        flow.drain = undefined;
      }
    }
  }
  async function response(flow, raw) {
    const end = raw.indexOf("\r\n\r\n"),
      lines = raw.slice(0, end).split("\r\n");
    const match = /^(GET|HEAD) (\/[^\s]*) HTTP\/1\.[01]$/.exec(lines.shift());
    if (!match) return sendError(flow, 405, "Method Not Allowed");
    const [, method, path] = match,
      route = byIP.get(flow.ip);
    if (!route) return sendError(flow, 404, "Not Found");
    const headers = new Headers();
    for (const line of lines) {
      const at = line.indexOf(":");
      if (at < 1) return sendError(flow, 400, "Bad Request");
      const key = line.slice(0, at).trim().toLowerCase(),
        value = line.slice(at + 1).trim();
      if (key === "transfer-encoding" || (key === "content-length" && !/^0+$/.test(value)))
        return sendError(flow, 400, "Bad Request");
      if (key === "host" && value.toLowerCase() !== route.name && value.toLowerCase() !== route.name + ":80")
        return sendError(flow, 400, "Incorrect Host");
      if (["accept", "accept-language", "range", "if-none-match", "if-modified-since"].includes(key))
        headers.append(key, value);
    }
    const url = new URL(route.base.href);
    const relative = new URL(path, "http://" + route.name);
    if (relative.hostname !== route.name || path.startsWith("//")) return sendError(flow, 400, "Invalid URL");
    url.pathname = route.base.pathname + relative.pathname.slice(1);
    url.search = relative.search;
    if (!url.pathname.startsWith(route.base.pathname)) return sendError(flow, 400, "Invalid route path");
    stats.httpRequests++;
    let res;
    try {
      res = await fetch(url, { method, headers, credentials: "omit", signal: flow.ctl.signal });
    } catch {
      if (!flow.ctl.signal.aborted) return sendError(flow, 502, "Bad Gateway");
      return;
    }
    let head =
      "HTTP/1.0 " + res.status + " " + res.statusText.replace(/[\r\n]/g, " ") + "\r\nConnection: close\r\n";
    for (const key of ["content-type", "content-range", "accept-ranges", "etag", "last-modified"]) {
      const value = res.headers.get(key);
      if (value) head += key + ": " + value + "\r\n";
    }
    await write(flow, encoder.encode(head + "\r\n"));
    if (method === "GET" && res.body) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await write(flow, value);
          stats.httpBodyBytes += value.length;
        }
      } finally {
        reader.releaseLock();
      }
    }
    core.tcp_finish(flow.id, false);
  }
  async function sendError(flow, code, reason) {
    await write(
      flow,
      encoder.encode(
        "HTTP/1.0 " + code + " " + reason + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      ),
    );
    core.tcp_finish(flow.id, false);
  }
  function handle(flow, fn) {
    flow.started = true;
    // Do not enter the gateway from a callback before its current packet has
    // finished advancing sequence numbers and filling the receive queue.
    queueMicrotask(() =>
      fn().catch(() => {
        if (!flow.ctl.signal.aborted) core.tcp_finish(flow.id, true);
      }),
    );
  }
  function relayHost(ip) {
    if (!relay || !ip || ip >>> 24 >= 224 || ip >>> 8 === 0x0a0002 || byIP.has(ip)) return;
    if (ip >= 0xc6120000 && ip < 0xc6140000) return aliases.get(ip);
    return [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join(".");
  }
  function relayTcp(id, ip, port) {
    const f = { id, ip, ctl: new AbortController(), incoming: Promise.resolve(), queued: 0 };
    flows.set(id, f);
    stats.wispTcp++;
    f.stream = relay.open(1, relayHost(ip), port, {
      sent(n) {
        if (!f.ctl.signal.aborted) core.tcp_credit(id, n);
      },
      data(bytes) {
        if (f.ctl.signal.aborted) return;
        f.queued += bytes.length;
        if (f.queued > 4 * 1024 * 1024) {
          core.tcp_finish(id, true);
          return;
        }
        f.incoming = f.incoming
          .then(async () => {
            if (!f.ctl.signal.aborted) await write(f, bytes);
            f.queued -= bytes.length;
          })
          .catch(() => {
            if (!f.ctl.signal.aborted) core.tcp_finish(id, true);
          });
      },
      closed(reason) {
        if (f.ctl.signal.aborted) return;
        if (reason !== 2) {
          core.tcp_finish(id, true);
          return;
        }
        f.incoming.then(() => {
          if (!f.ctl.signal.aborted) core.tcp_finish(id, false);
        });
      },
    });
  }
  const imports = {
    network: {
      deliver(p, n) {
        device.receiveFrame(memory().slice(p, p + n));
      },
      lookup(p, n) {
        const name = decoder.decode(memory().subarray(p, p + n));
        if (byName.has(name)) return byName.get(name);
        if (!relay || !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(name)) return 0;
        let ip = names.get(name);
        if (ip) names.delete(name);
        else {
          if (names.size >= 4096) {
            const oldest = names.keys().next().value;
            aliases.delete(names.get(oldest));
            names.delete(oldest);
          }
          do {
            nextAlias = (nextAlias % 131070) + 1;
            ip = 0xc6120000 + nextAlias;
          } while (aliases.has(ip));
          aliases.set(ip, name);
        }
        names.set(name, ip);
        return ip;
      },
      listen_mode(ip, port) {
        ip >>>= 0;
        if (byIP.has(ip)) return port === 80 ? 1 : 0;
        return relayHost(ip) ? 2 : 0;
      },
      udp_event(src, dst, sport, dport, p, n) {
        src >>>= 0;
        dst >>>= 0;
        const host = relayHost(dst);
        if (!host) return;
        const key = [src, dst, sport, dport].join("/");
        let d = datagrams.get(key);
        if (!d) {
          if (datagrams.size >= 64) {
            stats.wispUdpDropped++;
            return;
          }
          d = {};
          datagrams.set(key, d);
          stats.wispUdp++;
          d.stream = relay.open(2, host, dport, {
            data(bytes) {
              if (bytes.length > 65507) {
                stats.wispUdpDropped++;
                return;
              }
              d.seen = performance.now();
              memory().set(bytes, core.udp_buffer());
              core.udp_deliver(dst, src, dport, sport, bytes.length);
            },
            closed() {
              datagrams.delete(key);
            },
          });
        }
        d.seen = performance.now();
        d.stream.write(memory().slice(p, p + n));
      },
      tcp_event(id, kind, ip, p, n) {
        id >>>= 0;
        ip >>>= 0;
        let flow = flows.get(id);
        if (kind === 0) {
          relayTcp(id, ip, n);
          return;
        }
        if (kind === 2) {
          if (flow) clear(flow);
          return;
        }
        if (kind === 3) {
          flow?.drain?.resolve();
          return;
        }
        if (flow?.stream) {
          if (kind === 1) flow.stream.write(memory().slice(p, p + n));
          return;
        }
        if (!flow) {
          flow = { id, ip, head: "", started: false, ctl: new AbortController() };
          flows.set(id, flow);
        }
        if (flow.started) return;
        if (kind === 4) {
          handle(flow, () => sendError(flow, 400, "Bad Request"));
          return;
        }
        flow.head += decoder.decode(memory().subarray(p, p + n));
        if (flow.head.length > 16384) handle(flow, () => sendError(flow, 431, "Request Header Too Large"));
        else if (flow.head.includes("\r\n\r\n")) handle(flow, () => response(flow, flow.head));
      },
    },
  };
  core = (await WebAssembly.instantiateStreaming(fetch(new URL("gateway.wasm", import.meta.url)), imports))
    .instance.exports;
  if (servers.length) relay = (await import("./wisp.mjs")).wispTransport(core, servers, stats);
  memory().set(device.mac, core.gateway_mac());
  core.gateway_configure(crypto.getRandomValues(new Uint32Array(1))[0], performance.now() >>> 0);
  function tick() {
    const now = performance.now();
    for (const [key, d] of datagrams)
      if (now - d.seen >= 10000) {
        d.stream.close();
        datagrams.delete(key);
      }
    active = core.gateway_tick(now >>> 0) + datagrams.size;
    if (active && !timer) timer = setInterval(tick, 200);
    if (!active && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }
  return {
    stats,
    save() {
      return relay ? { wisp: { next: nextAlias, names: [...names] } } : {};
    },
    restore(saved) {
      if (!saved) return;
      if (
        !relay ||
        !Array.isArray(saved.names) ||
        saved.names.length > 4096 ||
        !Number.isInteger(saved.next) ||
        saved.next < 0 ||
        saved.next > 131070
      )
        throw new Error("Invalid Wisp name table in snapshot");
      nextAlias = saved.next;
      for (const row of saved.names) {
        if (!Array.isArray(row) || row.length !== 2) throw new Error("Invalid Wisp name entry");
        const [name, ip] = row;
        if (
          typeof name !== "string" ||
          !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(name) ||
          name.length > 253 ||
          !Number.isInteger(ip) ||
          ip <= 0xc6120000 ||
          ip >= 0xc613ffff ||
          names.has(name) ||
          aliases.has(ip)
        )
          throw new Error("Invalid Wisp name entry");
        names.set(name, ip);
        aliases.set(ip, name);
      }
    },
    get busy() {
      return active > 0;
    },
    send(frame) {
      if (frame.length > 65550) return;
      memory().set(frame, core.gateway_input());
      core.gateway_receive(frame.length);
      tick();
    },
  };
}
