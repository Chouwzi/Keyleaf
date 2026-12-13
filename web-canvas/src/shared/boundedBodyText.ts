/**
 * Reads a response body into text without ever holding more than `maxBytes` in
 * memory. A body that grows past the limit is abandoned and reported as `null`
 * rather than cut short, so a broken or hostile server can neither exhaust
 * memory nor leave behind a half-cut body that no longer parses.
 *
 * Streamed reading is used when the environment offers it (browsers and Node
 * both do); otherwise the whole body is read and then measured.
 */
export async function readBoundedBodyText(
  res: Response,
  maxBytes: number,
): Promise<string | null> {
  const body = res.body as ReadableStream<Uint8Array> | null;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    return text.length > maxBytes ? null : text;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already be closed; nothing to release.
    }
  }
}
