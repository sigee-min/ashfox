import assert from 'node:assert/strict';
import { type BinaryLike, Hash, hash } from 'node:crypto';
import { registerSha256ByteHasher } from '../../src/provenance/digest';

/** Scope a registration (null selects the portable digest) to synchronous test work. */
export const withSha256Hashers = <T>(
  bytes: Parameters<typeof registerSha256ByteHasher>[0],
  text: Parameters<typeof registerSha256ByteHasher>[1],
  run: () => T,
): T => {
  const restore = registerSha256ByteHasher(bytes, text);
  try {
    return run();
  } finally {
    restore();
  }
};

// The Node host hashes atlas buffers natively. Restore the portable engine after each operation.
export const withNodeBytes = <T>(run: () => T) =>
  withSha256Hashers((bytes) => hash('sha256', bytes), null, run);

export const withEncodeGuard = <T>(fn: () => T): T => {
  const originalEncode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function encodeGuard(): never {
    throw new Error('Unexpected full-buffer TextEncoder.prototype.encode call');
  };
  try {
    return fn();
  } finally {
    TextEncoder.prototype.encode = originalEncode;
  }
};

export const withBoundedNodeHashGuard = <T>(
  maxChunkBytes: number,
  fn: () => T,
): { readonly result: T; readonly updateCalls: number; readonly maxBytesSeen: number } => {
  const originalUpdate = Hash.prototype.update;
  const invokeBinaryUpdate: (this: Hash, input: NodeJS.ArrayBufferView) => Hash = originalUpdate;
  let updateCalls = 0;
  let maxBytesSeen = 0;
  const guardedUpdate: typeof Hash.prototype.update = function guardedHashUpdate(
    this: Hash,
    data: BinaryLike,
  ): Hash {
    if (typeof data === 'string') {
      assert.fail('Unexpected full-string Hash.prototype.update(text, encoding) call');
    }
    assert.ok(
      data.byteLength <= maxChunkBytes,
      `Expected bounded Hash.update chunk <= ${maxChunkBytes} bytes, got ${data.byteLength}`,
    );
    updateCalls += 1;
    if (data.byteLength > maxBytesSeen) maxBytesSeen = data.byteLength;
    return invokeBinaryUpdate.call(this, data);
  };
  Hash.prototype.update = guardedUpdate;
  try {
    return { result: withEncodeGuard(fn), updateCalls, maxBytesSeen };
  } finally {
    Hash.prototype.update = originalUpdate;
  }
};
