import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { parseSpriteSource } from '../../src/project/sprite/source';
import { sha256Digest, sha256Utf8ChunksDigest } from '../../src/provenance/digest';

const referenceHash = (value: string): string =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

const measureHashAllocations = (size: number) => {
  const file = 'hashcheck.ashfox';
  const parsed = parseSpriteSource(
    `ashfox 1
sprite hashcheck {
  export resource ink : material { ramp { mode = auto; base = #097bda; preset = metal; } }
  profile = item;
  canvas = (${size}px, ${size}px);
  rect stamp { x = 2px; y = 3px; width = ${size - 4}px; height = ${size - 6}px; material = ink; shade { form = round; model = metal; light = top_left; contrast = 2; } }
}`,
    file,
  );
  const join = Uint8Array.prototype.join;
  const encode = TextEncoder.prototype.encode;
  const encodeInto = TextEncoder.prototype.encodeInto;
  let maxJoinedChars = 0;
  let maxEncodedChars = 0;
  let maxUtf8Bytes = 0;
  const joinMock = mock.method(
    Uint8Array.prototype,
    'join',
    function (this: Uint8Array, separator?: string) {
      const joined = join.call(this, separator);
      maxJoinedChars = Math.max(maxJoinedChars, joined.length);
      return joined;
    },
  );
  const encodeMock = mock.method(
    TextEncoder.prototype,
    'encode',
    function (this: TextEncoder, value?: string) {
      const bytes = encode.call(this, value);
      maxEncodedChars = Math.max(maxEncodedChars, value?.length ?? 0);
      maxUtf8Bytes = Math.max(maxUtf8Bytes, bytes.byteLength);
      return bytes;
    },
  );
  const encodeIntoMock = mock.method(
    TextEncoder.prototype,
    'encodeInto',
    function (this: TextEncoder, value: string, scratch: Uint8Array) {
      maxEncodedChars = Math.max(maxEncodedChars, value.length);
      maxUtf8Bytes = Math.max(maxUtf8Bytes, scratch.buffer.byteLength);
      return encodeInto.call(this, value, scratch);
    },
  );
  try {
    const result = compileSpriteDocument(
      { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
      file,
    );
    assert.ok(result.ok, result.ok ? undefined : JSON.stringify(result.diagnostics));
    return {
      product: result.products[0]!,
      maxJoinedChars,
      maxEncodedChars,
      maxUtf8Bytes,
    };
  } finally {
    encodeIntoMock.mock.restore();
    encodeMock.mock.restore();
    joinMock.mock.restore();
  }
};

for (const size of [64, 128, 256]) {
  const { product, maxJoinedChars, maxEncodedChars, maxUtf8Bytes } = measureHashAllocations(size);
  const legacyPreimage = JSON.stringify({
    height: size,
    kind: 'sprite',
    rgba: Array.from(product.raster.rgba.copy()),
    width: size,
  });
  assert.equal(product.receipt.productHash, referenceHash(legacyPreimage), `${size}px receipt`);
  assert.ok(maxJoinedChars <= 4096, `${size}px joined ${maxJoinedChars} chars`);
  assert.ok(maxEncodedChars <= 4096, `${size}px encoded ${maxEncodedChars} chars`);
  assert.ok(maxUtf8Bytes <= 4096, `${size}px allocated ${maxUtf8Bytes} UTF-8 bytes`);
}

const fragments = [
  'a'.repeat(1023) + '🐦',
  '\ud83d',
  '',
  '\udc26',
  '\ud800',
  '물'.repeat(1024),
  '\ud800',
];
function* interleavedFragments(): IterableIterator<string> {
  for (const fragment of fragments) {
    assert.equal(sha256Digest(fragment), referenceHash(fragment));
    yield fragment;
  }
}

assert.equal(sha256Utf8ChunksDigest(interleavedFragments()), referenceHash(fragments.join('')));
