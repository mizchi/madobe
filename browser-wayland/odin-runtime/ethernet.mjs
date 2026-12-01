export const defaultMac = "52:54:00:12:34:56";
export function macBytes(value = defaultMac) {
  if (value instanceof Uint8Array && value.length === 6) return value.slice();
  if (typeof value !== "string" || !/^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(value))
    throw new RangeError("Invalid guest MAC address");
  return Uint8Array.from(value.split(":"), (n) => Number.parseInt(n, 16));
}
export function ethernetDevice(memory, mac, raise, send) {
  const frames = [];
  const stats = { fromGuest: 0, fromGuestBytes: 0, toGuest: 0, toGuestBytes: 0, dropped: 0 };
  return {
    mac,
    stats,
    receiveFrame(frame) {
      if (
        !(frame instanceof Uint8Array) ||
        frame.length < 14 ||
        frame.length > 65550 ||
        frames.length >= 256
      ) {
        stats.dropped++;
        return;
      }
      frames.push(frame);
      raise();
    },
    get busy() {
      return frames.length > 0;
    },
    imports: {
      transmit_frame(p, n) {
        stats.fromGuest++;
        stats.fromGuestBytes += n;
        send(memory.slice(p, p + n));
      },
      receive_length() {
        return frames[0]?.length ?? 0;
      },
      receive_frame(p, cap) {
        const frame = frames.shift();
        if (!frame) return 0;
        if (p) memory.set(frame.subarray(0, cap), p);
        stats.toGuest++;
        stats.toGuestBytes += frame.length;
        return frame.length;
      },
    },
  };
}
