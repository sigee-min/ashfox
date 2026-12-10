import * as fs from 'node:fs';

const PROBE_BYTE = Buffer.allocUnsafe(1);
const GROWTH_CHUNK_BYTES = 64 * 1024;

interface ResizableArrayBuffer extends ArrayBuffer {
  resize(newByteLength: number): void;
}

type BoundedReadResult =
  | { readonly status: 'ok'; readonly bytes: Buffer; readonly mtimeMs: number }
  | { readonly status: 'truncated'; readonly bytes: Buffer; readonly mtimeMs: number }
  | { readonly status: 'over-budget' }
  | { readonly status: 'not-file' }
  | { readonly status: 'open-error'; readonly error: unknown };

const allocateResizableBuffer = (
  initialLength: number,
  maxByteLength: number,
): ResizableArrayBuffer => {
  const created: unknown = Reflect.construct(ArrayBuffer, [initialLength, { maxByteLength }]);
  return created as ResizableArrayBuffer;
};

const readExactOrShort = (fd: number, bytes: Buffer, targetSize: number): number => {
  let offset = 0;
  while (offset < targetSize) {
    const n = fs.readSync(fd, bytes, offset, targetSize - offset, null);
    if (n <= 0) break;
    offset += n;
  }
  return offset;
};

const readGrowthWithinLimit = (
  fd: number,
  backing: ResizableArrayBuffer,
  bytes: Buffer,
  initialLength: number,
  firstExtraByte: number,
  maxBytes: number,
): Buffer | null => {
  if (initialLength >= maxBytes) {
    backing.resize(0);
    return null;
  }
  let capacity = Math.min(maxBytes, initialLength + GROWTH_CHUNK_BYTES);
  backing.resize(capacity);
  bytes[initialLength] = firstExtraByte;
  let total = initialLength + 1;
  while (total < maxBytes) {
    if (total === capacity) {
      capacity = Math.min(maxBytes, capacity + GROWTH_CHUNK_BYTES);
      backing.resize(capacity);
    }
    const n = fs.readSync(fd, bytes, total, capacity - total, null);
    if (n <= 0) {
      backing.resize(total);
      return bytes;
    }
    total += n;
  }
  if (fs.readSync(fd, PROBE_BYTE, 0, 1, null) > 0) {
    backing.resize(0);
    return null;
  }
  backing.resize(total);
  return bytes;
};

/**
 * Reads a regular file without following symlinks and without allocating above `maxBytes`.
 * Rejects files whose `fstat` size exceeds `maxBytes` before allocation and enforces the
 * same byte cap if the file grows concurrently after `fstat`.
 */
export const readRegularFileBounded = (target: string, maxBytes: number): BoundedReadResult => {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return { status: 'over-budget' };
  const limit = Math.floor(maxBytes);
  let fd: number;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    // Open without waiting for a FIFO writer so the descriptor can be checked below.
    fd = fs.openSync(target, O_RDONLY | O_NOFOLLOW | (O_NONBLOCK ?? 0));
  } catch (error) {
    return { status: 'open-error', error };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { status: 'not-file' };
    if (stat.size > limit) return { status: 'over-budget' };
    const backing = allocateResizableBuffer(stat.size, limit);
    const bytes = Buffer.from(backing);
    const read = readExactOrShort(fd, bytes, stat.size);
    if (read < stat.size) {
      backing.resize(read);
      return { status: 'truncated', bytes, mtimeMs: stat.mtimeMs };
    }
    if (fs.readSync(fd, PROBE_BYTE, 0, 1, null) <= 0) {
      return { status: 'ok', bytes, mtimeMs: stat.mtimeMs };
    }
    const grown = readGrowthWithinLimit(fd, backing, bytes, stat.size, PROBE_BYTE[0]!, limit);
    return grown
      ? { status: 'ok', bytes: grown, mtimeMs: stat.mtimeMs }
      : { status: 'over-budget' };
  } finally {
    fs.closeSync(fd);
  }
};
