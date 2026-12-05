/** Assemble complete SSE events independently of the HTTP and UTF-8 chunk boundaries. */
export async function* dataEvents(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const eol = /\r\n|[\r\n]/g;
  let buffer = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      eol.lastIndex = 0;
      let consumed = 0;
      for (let match = eol.exec(buffer); match; match = eol.exec(buffer)) {
        // Leave a trailing CR buffered until the next read can resolve CRLF.
        if (!done && match[0] === '\r' && match.index === buffer.length - 1) break;
        const line = buffer.slice(consumed, match.index);
        consumed = eol.lastIndex;
        if (!line && data.length) {
          yield data.join('\n');
          data = [];
        } else if (line === 'data' || line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (done) return;
      buffer = buffer.slice(consumed);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
