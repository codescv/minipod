import { MiniPodError } from '../errors';

function concatChunks(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Hard ceiling on decompressed sync payload size (gzip-bomb / DoS guard). A realistic 5,000-entry
 * progress doc plus subscriptions/queue is well under 4 MB of compact JSON.
 */
export const MAX_DECOMPRESSED_SYNC_BYTES = 32 * 1024 * 1024;

async function runTransformStream(
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
  maxOutputBytes: number = Number.POSITIVE_INFINITY,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  let overLimit = false;

  // Write and read concurrently so large (>800 KB) buffers never deadlock on stream backpressure.
  const writePromise = (async () => {
    const slice =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    try {
      await writer.write(slice as unknown as BufferSource);
      await writer.close();
    } catch (err) {
      // Reader aborted the stream after exceeding the output ceiling: the write side errors too.
      if (!overLimit) throw err;
    }
  })();

  const readPromise = (async () => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxOutputBytes) {
          overLimit = true;
          await reader.cancel().catch(() => undefined);
          await writer.abort().catch(() => undefined);
          throw new MiniPodError(
            'sync-schema',
            `Decompressed sync payload exceeds ${maxOutputBytes} bytes`,
            { details: { maxDecompressedBytes: maxOutputBytes } },
          );
        }
        chunks.push(value);
      }
    }
    return concatChunks(chunks, total);
  })();

  try {
    const [, output] = await Promise.all([writePromise, readPromise]);
    return output;
  } catch (err) {
    if (err instanceof MiniPodError && err.code === 'sync-schema') throw err;
    throw new MiniPodError('sync-schema', 'Failed to process gzip stream', { cause: err });
  }
}

/**
 * Compresses raw bytes with gzip via standard `CompressionStream('gzip')`.
 */
export async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new MiniPodError('unsupported', 'CompressionStream is not available in this runtime');
  }
  return runTransformStream(bytes, new CompressionStream('gzip'));
}

/**
 * Decompresses gzip bytes via standard `DecompressionStream('gzip')`, aborting with
 * `MiniPodError('sync-schema')` as soon as the output exceeds `maxOutputBytes`
 * (default `MAX_DECOMPRESSED_SYNC_BYTES`, gzip-bomb guard).
 */
export async function gzipDecompress(
  bytes: Uint8Array,
  maxOutputBytes: number = MAX_DECOMPRESSED_SYNC_BYTES,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new MiniPodError('unsupported', 'DecompressionStream is not available in this runtime');
  }
  return runTransformStream(bytes, new DecompressionStream('gzip'), maxOutputBytes);
}

/** Checks for gzip magic header bytes (`0x1f 0x8b`). */
export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Checks if a string starts with Base64-encoded gzip magic (`H4sI`). */
export function isGzipBase64(content: string): boolean {
  return content.trimStart().startsWith('H4sI');
}
