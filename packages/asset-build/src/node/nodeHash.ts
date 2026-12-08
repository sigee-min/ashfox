import { createHash } from 'node:crypto';
import { registerSha256ByteHasher } from '@ashfox/engine-core';
import { registerFastHasher } from '../shared/digest';

const UTF8_ENCODER = new TextEncoder();
const UTF8_CHUNK_CHARS = 1024;
const UTF8_SCRATCH = new Uint8Array(4096);

let registered = false;

const nextUtf8ChunkEnd = (value: string, start: number): number => {
  const end = Math.min(start + UTF8_CHUNK_CHARS, value.length);
  if (end >= value.length) return end;
  const code = value.charCodeAt(end - 1);
  if (code < 0xd800 || code > 0xdbff) return end;
  const next = value.charCodeAt(end);
  return next >= 0xdc00 && next <= 0xdfff ? end + 1 : end;
};

const hashTextSummary = (text: string): { readonly hex: string; readonly byteLength: number } => {
  const hash = createHash('sha256');
  let byteLength = 0;
  let offset = 0;
  while (offset < text.length) {
    const end = nextUtf8ChunkEnd(text, offset);
    const { written } = UTF8_ENCODER.encodeInto(text.slice(offset, end), UTF8_SCRATCH);
    offset = end;
    byteLength += written;
    if (written > 0) hash.update(UTF8_SCRATCH.subarray(0, written));
  }
  return { hex: hash.digest('hex'), byteLength };
};

/** Registers Node's native OpenSSL SHA-256 implementation with `shared/digest` and `engine-core`. */
const ensureNodeHasher = (): void => {
  if (registered) return;
  registered = true;
  const hashBytes = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  registerFastHasher({
    hashBytes,
    hashText: (text) => hashTextSummary(text).hex,
  });
  registerSha256ByteHasher(hashBytes, hashTextSummary);
};

ensureNodeHasher();
