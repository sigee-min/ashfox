import { createHash } from 'node:crypto';
import { registerSha256ByteHasher } from '@ashfox/engine-core';
import { registerFastHasher } from '../shared/digest';

let registered = false;

/** Registers Node's native OpenSSL SHA-256 implementation with `shared/digest` and `engine-core`. */
const ensureNodeHasher = (): void => {
  if (registered) return;
  registered = true;
  const hashBytes = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const hashText = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  registerFastHasher({
    hashBytes,
    hashText,
  });
  registerSha256ByteHasher(hashBytes, (text) => ({
    hex: hashText(text),
    byteLength: Buffer.byteLength(text, 'utf8'),
  }));
};

ensureNodeHasher();
