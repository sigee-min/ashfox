import * as fs from 'node:fs';

const PROBE_BYTE = Buffer.allocUnsafe(1);
const GROWTH_CHUNK_BYTES = 64 * 1024;

type BoundedReadResult =
  | { readonly status: 'ok'; readonly bytes: Buffer; readonly mtimeMs: number }
  | { readonly status: 'truncated'; readonly bytes: Buffer; readonly mtimeMs: number }
  | { readonly status: 'over-budget' }
  | { readonly status: 'not-file' }
  | { readonly status: 'open-error'; readonly error: unknown };

const readExactOrShort = (
  fd: number,
  targetSize: number,
): { readonly bytes: Buffer; readonly read: number } => {
  const bytes = Buffer.allocUnsafe(targetSize);
  let offset = 0;
  while (offset < targetSize) {
    const n = fs.readSync(fd, bytes, offset, targetSize - offset, null);
    if (n <= 0) break;
    offset += n;
  }
  return { bytes, read: offset };
};

const readGrowthWithinLimit = (
  fd: number,
  initial: Buffer,
  firstExtraByte: number,
  maxBytes: number,
): Buffer | null => {
  let remaining = maxBytes - initial.byteLength;
  if (remaining <= 0) return null;
  const chunks: Buffer[] = [initial, Buffer.from([firstExtraByte])];
  let total = initial.byteLength + 1;
  remaining -= 1;
  while (remaining > 0) {
    const chunk = Buffer.allocUnsafe(Math.min(remaining, GROWTH_CHUNK_BYTES));
    const n = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
    if (n <= 0) return Buffer.concat(chunks, total);
    chunks.push(n === chunk.byteLength ? chunk : chunk.subarray(0, n));
    total += n;
    remaining -= n;
  }
  return fs.readSync(fd, PROBE_BYTE, 0, 1, null) > 0 ? null : Buffer.concat(chunks, total);
};

/**
 * Reads a regular file without following symlinks and without allocating above `maxBytes`.
 * Rejects files whose `fstat` size exceeds `maxBytes` before allocation and enforces the
 * same byte cap if the file grows concurrently after `fstat`.
 */
export const readRegularFileBounded = (target: string, maxBytes: number): BoundedReadResult => {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return { status: 'over-budget' };
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    return { status: 'open-error', error };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { status: 'not-file' };
    if (stat.size > maxBytes) return { status: 'over-budget' };
    const { bytes, read } = readExactOrShort(fd, stat.size);
    if (read < stat.size) {
      return { status: 'truncated', bytes: bytes.subarray(0, read), mtimeMs: stat.mtimeMs };
    }
    if (fs.readSync(fd, PROBE_BYTE, 0, 1, null) <= 0) {
      return { status: 'ok', bytes, mtimeMs: stat.mtimeMs };
    }
    const grown = readGrowthWithinLimit(fd, bytes, PROBE_BYTE[0]!, maxBytes);
    return grown
      ? { status: 'ok', bytes: grown, mtimeMs: stat.mtimeMs }
      : { status: 'over-budget' };
  } finally {
    fs.closeSync(fd);
  }
};
