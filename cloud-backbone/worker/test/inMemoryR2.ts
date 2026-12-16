import { computeSha256Hex } from '../src/r2Audio';
import type {
  R2BucketLike,
  R2GetOptions,
  R2ListOptions,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2ObjectsLike,
  R2PutOptions,
} from '../src/types';

interface StoredR2Entry {
  bytes: Uint8Array;
  etag: string;
  uploaded: Date;
  httpMetadata?: R2PutOptions['httpMetadata'];
  customMetadata?: Record<string, string>;
}

async function toBytes(
  value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return copy;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Deterministic in-memory R2Bucket implementation for unit and router tests.
 */
export class InMemoryR2Bucket implements R2BucketLike {
  private readonly store = new Map<string, StoredR2Entry>();
  private readonly clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  async put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
    options?: R2PutOptions,
  ): Promise<R2ObjectLike> {
    const bytes = await toBytes(value);
    const sha = await computeSha256Hex(bytes);
    const etag = `"${sha.slice(0, 32)}"`;
    const uploaded = new Date(this.clock());
    this.store.set(key, {
      bytes,
      etag,
      uploaded,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
    });
    return {
      key,
      size: bytes.byteLength,
      etag,
      uploaded,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
    };
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBodyLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;

    let slice = entry.bytes;
    if (options?.range) {
      const { offset, length, suffix } = options.range;
      if (suffix !== undefined) {
        const start = Math.max(0, entry.bytes.byteLength - suffix);
        slice = entry.bytes.subarray(start);
      } else {
        const start = offset ?? 0;
        const end =
          length !== undefined
            ? Math.min(entry.bytes.byteLength, start + length)
            : entry.bytes.byteLength;
        slice = entry.bytes.subarray(start, end);
      }
    }

    const copied = new Uint8Array(slice.byteLength);
    copied.set(slice);

    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
      body: bytesToReadableStream(copied),
      async arrayBuffer() {
        return copied.buffer.slice(copied.byteOffset, copied.byteOffset + copied.byteLength);
      },
    };
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options?: R2ListOptions): Promise<R2ObjectsLike> {
    const prefix = options?.prefix ?? '';
    const limit = Math.max(1, Math.min(1000, options?.limit ?? 1000));
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort((a, b) => a.localeCompare(b));
    const startIdx = options?.cursor ? Math.max(0, Number.parseInt(options.cursor, 10) || 0) : 0;
    const slice = keys.slice(startIdx, startIdx + limit);
    const objects: R2ObjectLike[] = slice.map((k) => {
      const entry = this.store.get(k)!;
      return {
        key: k,
        size: entry.bytes.byteLength,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
      };
    });
    const nextIdx = startIdx + slice.length;
    const truncated = nextIdx < keys.length;
    return {
      objects,
      truncated,
      cursor: truncated ? String(nextIdx) : undefined,
    };
  }

  listKeys(): string[] {
    return [...this.store.keys()].sort((a, b) => a.localeCompare(b));
  }
}
