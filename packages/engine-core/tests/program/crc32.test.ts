import assert from 'node:assert/strict';
import { crc32 } from '@ashfox/internal-contracts';

assert.equal(crc32(new Uint8Array(0)), 0x00000000);

const checkBytes = Uint8Array.from('123456789', (ch) => ch.charCodeAt(0));
assert.equal(crc32(checkBytes), 0xcbf43926);

const padded = new Uint8Array([0xaa, 0xbb, ...checkBytes, 0xcc]);
assert.equal(crc32(padded, 2, 2 + checkBytes.length), 0xcbf43926);

const iendChunkType = Uint8Array.from('IEND', (ch) => ch.charCodeAt(0));
assert.equal(crc32(iendChunkType), 0xae426082);
