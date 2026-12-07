import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CdpFrameBuffer } from '../../src/observe/cdpFrames';

const main = (): void => {
  const buffer = new CdpFrameBuffer(1024);

  assert.deepEqual(buffer.push(Buffer.alloc(0)), []);

  const first = JSON.stringify({ id: 1, result: { ok: true } });
  const second = JSON.stringify({ id: 2, result: { label: '한글-😀-cdp' } });
  const multi = Buffer.from(`${first}\0${second}\0{"id":3`, 'utf8');
  assert.deepEqual(buffer.push(multi), [first, second]);
  assert.deepEqual(buffer.push(Buffer.from(',"result":{}}\0', 'utf8')), ['{"id":3,"result":{}}']);

  // Split a single frame across 1-byte chunks, including multi-byte UTF-8 boundaries.
  const utf8Payload = JSON.stringify({ id: 4, result: { text: 'αβγ-한국어-🚀' } });
  const utf8Bytes = Buffer.from(`${utf8Payload}\0`, 'utf8');
  const collected: string[] = [];
  for (let i = 0; i < utf8Bytes.length; i += 1) {
    collected.push(...buffer.push(utf8Bytes.subarray(i, i + 1))!);
  }
  assert.deepEqual(collected, [utf8Payload]);

  // Accumulate a large multi-chunk frame without intermediate NULs.
  const bigMsg = JSON.stringify({ id: 5, result: { data: 'x'.repeat(256 * 1024) } });
  const bigBuf = new CdpFrameBuffer(512 * 1024);
  const rawBig = Buffer.from(`${bigMsg}\0`, 'utf8');
  const outBig: string[] = [];
  for (let offset = 0; offset < rawBig.length; offset += 1024) {
    const res = bigBuf.push(rawBig.subarray(offset, offset + 1024));
    assert.ok(res !== null);
    outBig.push(...res);
  }
  assert.deepEqual(outBig, [bigMsg]);

  // Empty frames and overflow reset.
  assert.deepEqual(buffer.push(Buffer.from('\0\0', 'utf8')), ['', '']);
  assert.deepEqual(buffer.push(Buffer.from('a'.repeat(500), 'utf8')), []);
  assert.equal(buffer.push(Buffer.from('b'.repeat(600), 'utf8')), null);
  assert.deepEqual(buffer.push(Buffer.from('{"id":6}\0', 'utf8')), ['{"id":6}']);

  // Headless Chrome observer CSP must permit blob: in connect-src so Three.js GLTFLoader
  // ImageBitmapLoader can fetch embedded GLB bufferView PNG textures.
  const chromeSrc = fs.readFileSync(path.join(__dirname, '../../src/observe/chrome.ts'), 'utf8');
  const connectSrc = /connect-src\s+([^;"']+)/.exec(chromeSrc);
  assert.ok(connectSrc, 'chrome.ts must declare a connect-src CSP directive');
  assert.ok(
    /\bblob:/.test(connectSrc[1]!),
    `chrome.ts connect-src must allow blob: for embedded GLB textures, got: ${connectSrc[1]}`,
  );

  console.log('CDP frame buffer handles split, multi-frame, UTF-8, and overflow chunks');
};

main();
