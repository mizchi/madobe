// A MessagePort crosses the Worker boundary. The Odin VSOCK device owns the
// connection and its credits. A read returns credit only when a consumer pulls.
const brokenPipe = () => Object.assign(new Error("Guest closed its input"), { code: "EPIPE" });

export function byteStream(port, signal) {
  const queue = [];
  const closed = Promise.withResolvers();
  let input,
    waiting = false,
    eof = false,
    ended = false,
    write;
  const take = () => {
    if (!waiting) return;
    if (queue.length) {
      const bytes = queue.shift();
      input.enqueue(bytes);
      port.postMessage({ type: "consumed", bytes: bytes.length });
      waiting = false;
    } else if (eof) {
      waiting = false;
      input.close();
    }
  };
  const shutdown = (flags) => port.postMessage({ type: "shutdown", flags });
  const close = () => {
    if (!ended) shutdown(3);
    return closed.promise;
  };
  function finish(error) {
    if (ended) return;
    ended = true;
    signal.removeEventListener("abort", aborted);
    if (write) {
      write.reject(error || brokenPipe());
      write = undefined;
    }
    eof = true;
    if (error) {
      queue.length = 0;
      input.error(error);
    } else take();
    port.close();
    closed.resolve({ error });
  }
  const aborted = () => finish(signal.reason);
  const readable = new ReadableStream(
    {
      start(controller) {
        input = controller;
      },
      pull() {
        waiting = true;
        take();
      },
      cancel() {
        queue.length = 0;
        waiting = false;
        shutdown(1);
      },
    },
    { highWaterMark: 0 },
  );
  const writable = new WritableStream({
    write(bytes) {
      if (typeof bytes === "string") bytes = new TextEncoder().encode(bytes);
      if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected a string or byte array");
      if (ended) throw brokenPipe();
      return new Promise((resolve, reject) => {
        write = { resolve, reject };
        // The caller retains its input buffer.
        port.postMessage({ type: "write", bytes });
      });
    },
    close() {
      shutdown(2);
    },
    abort: close,
  });
  port.onmessage = ({ data }) => {
    switch (data.type) {
      case "data":
        queue.push(data.bytes);
        take();
        break;
      case "eof":
        eof = true;
        take();
        break;
      case "written":
        write?.resolve();
        write = undefined;
        break;
      case "write-error":
        write?.reject(brokenPipe());
        write = undefined;
        break;
      case "closed":
        finish(data.reset ? new Error("Guest reset the connection") : null);
        break;
    }
  };
  signal.addEventListener("abort", aborted, { once: true });
  if (signal.aborted) aborted();
  return { readable, writable, close, closed: closed.promise };
}

export function listen(onClose) {
  const pending = [],
    waiters = [];
  let closed = false;
  return {
    push(stream) {
      if (closed) stream.close();
      else if (waiters.length) waiters.shift()({ value: stream, done: false });
      else pending.push(stream);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (pending.length) return Promise.resolve({ value: pending.shift(), done: false });
      if (closed) return Promise.resolve({ done: true });
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      if (closed) return;
      closed = true;
      for (const s of pending.splice(0)) s.close();
      for (const w of waiters.splice(0)) w({ done: true });
      onClose();
    },
  };
}

// Keep the boot console available to the first stream reader. A subscriber
// sees new chunks immediately, and canceling the stream leaves the VM running.
export function kernelConsole() {
  const listeners = new Set();
  const limit = 1024 * 1024;
  let backlog = [],
    head = 0,
    length = 0;
  let stream,
    controller,
    closed = false;
  return {
    emit(bytes) {
      if (closed || !bytes.length) return;
      if (controller) controller.enqueue(bytes);
      else if (!stream) {
        backlog.push(bytes);
        length += bytes.length;
        while (length > limit) {
          const first = backlog[head],
            excess = length - limit;
          if (excess < first.length) {
            backlog[head] = first.slice(excess);
            length = limit;
          } else {
            length -= first.length;
            backlog[head++] = undefined;
          }
        }
        if (head > 512 && head * 2 > backlog.length) {
          backlog = backlog.slice(head);
          head = 0;
        }
      }
      for (const listener of listeners) listener(bytes);
    },
    listen(listener) {
      if (!closed) listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get stream() {
      return (stream ??= new ReadableStream({
        start(sink) {
          for (let i = head; i < backlog.length; i++) sink.enqueue(backlog[i]);
          backlog = [];
          length = head = 0;
          if (closed) sink.close();
          else controller = sink;
        },
        cancel() {
          controller = undefined;
        },
      }));
    },
    close() {
      closed = true;
      backlog = [];
      head = length = 0;
      controller?.close();
      controller = undefined;
      listeners.clear();
    },
  };
}
