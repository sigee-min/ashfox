import { createHash } from 'node:crypto';
import { encodeUtf8Chunks, registerSha256ByteHasher } from '@ashfox/engine-core/exports/nonWorld';

const UTF8_SCRATCH = new Uint8Array(4096);

// Module evaluation registers Node's native OpenSSL SHA-256 implementation with `engine-core`.
registerSha256ByteHasher(
  (pieces) => {
    const hash = createHash('sha256');
    for (const piece of pieces) hash.update(piece);
    return hash.digest('hex');
  },
  (text) => {
    const hash = createHash('sha256');
    const byteLength = encodeUtf8Chunks(text, UTF8_SCRATCH, (filled) => {
      hash.update(UTF8_SCRATCH.subarray(0, filled));
      return 0;
    });
    return { hex: hash.digest('hex'), byteLength };
  },
);
