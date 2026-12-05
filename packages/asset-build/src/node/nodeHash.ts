import { createHash } from 'node:crypto';
import { registerFastHasher } from '../shared/digest';

let registered = false;

/** Registers Node's native OpenSSL SHA-256 implementation with `shared/digest`. */
export const ensureNodeHasher = (): void => {
  if (registered) return;
  registered = true;
  registerFastHasher({
    hashBytes: (bytes) => createHash('sha256').update(bytes).digest('hex'),
    hashText: (text) => createHash('sha256').update(text, 'utf8').digest('hex'),
  });
};

ensureNodeHasher();
