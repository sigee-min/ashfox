import * as fs from 'node:fs';

const PROBE_BYTE = Buffer.allocUnsafe(1);
const GROWTH_CHUNK_BYTES = 64 * 1024;

interface ResizableArrayBuffer extends ArrayBuffer {
  resize(newByteLength: number): void;
}

interface ReadContents {
  readonly status: 'ok' | 'truncated';
  readonly bytes: Buffer;
}

export interface BoundedFile extends ReadContents {
  readonly initialStat: fs.Stats;
  readonly finalStat: fs.Stats;
}

type OverBudget = { readonly status: 'over-budget' };
type BoundedContents = ReadContents | OverBudget;

type BoundedReadResult<T = BoundedFile> =
  | T
  | OverBudget
  | { readonly status: 'not-file' }
  | { readonly status: 'open-error'; readonly error: unknown };

const allocateResizableBuffer = (
  initialLength: number,
  maxByteLength: number,
): ResizableArrayBuffer => {
  const created: unknown = Reflect.construct(ArrayBuffer, [initialLength, { maxByteLength }]);
  return created as ResizableArrayBuffer;
};

export const readExactOrShort = (fd: number, bytes: Buffer, targetSize: number): number => {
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

const readBoundedContents = (fd: number, size: number, limit: number): BoundedContents => {
  const backing = allocateResizableBuffer(size, limit);
  const bytes = Buffer.from(backing);
  const read = readExactOrShort(fd, bytes, size);
  if (read < size) {
    backing.resize(read);
    return { status: 'truncated', bytes };
  }
  if (fs.readSync(fd, PROBE_BYTE, 0, 1, null) <= 0) return { status: 'ok', bytes };
  const grown = readGrowthWithinLimit(fd, backing, bytes, size, PROBE_BYTE[0]!, limit);
  return grown ? { status: 'ok', bytes: grown } : { status: 'over-budget' };
};

export const withBoundedFile = <T>(
  target: string,
  maxBytes: number,
  read: (fd: number, stat: fs.Stats, limit: number) => T,
): BoundedReadResult<T> => {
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
    const initialStat = fs.fstatSync(fd);
    if (!initialStat.isFile()) return { status: 'not-file' };
    if (initialStat.size > limit) return { status: 'over-budget' };
    return read(fd, initialStat, limit);
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * Reads a regular file without following symlinks and without allocating above `maxBytes`.
 * Rejects files whose `fstat` size exceeds `maxBytes` before allocation and enforces the
 * same byte cap if the file grows concurrently after `fstat`.
 * Successful reads carry the descriptor's metadata before and after reading the bytes.
 */
export const readRegularFileBounded = (target: string, maxBytes: number): BoundedReadResult =>
  withBoundedFile(target, maxBytes, (fd, initialStat, limit) => {
    const contents = readBoundedContents(fd, initialStat.size, limit);
    if (contents.status === 'over-budget') return contents;
    return { ...contents, initialStat, finalStat: fs.fstatSync(fd) };
  });
