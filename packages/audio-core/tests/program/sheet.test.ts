import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import {
  encodeWav,
  evaluateSoundQuality,
  measure,
  renderSoundInspectSheet,
  type SoundProduct,
} from '../../src';

const loudness = createRequire(__filename)(
  '../../src/loudness',
) as typeof import('../../src/loudness');

const makeVariants = (channels: 1 | 2, count: number): readonly SoundProduct[] => {
  const frames = 4800;
  const rate = 48000;
  return Array.from({ length: count }, (_, variant) => {
    const period = 24 + variant * 4;
    const pcm = new Float64Array(frames * channels).map((_, sample) => {
      const frame = Math.floor(sample / channels);
      const phase = (frame + (sample % channels) * 2) % period;
      const gain = channels === 1 ? (10 - Math.floor(frame / 480)) / 32 : 0.25;
      return phase * 2 < period ? gain : -gain;
    });
    return {
      id: 'sheet',
      profile: channels === 1 ? 'ui' : 'ambient',
      variant: `take${variant + 1}`,
      frames,
      rawFrames: frames,
      sample_rate: rate,
      channels,
      wav: encodeWav(pcm, rate, channels),
      playback:
        channels === 1 ? { kind: 'oneshot' } : { kind: 'loop', startFrame: 0, endFrame: frames },
      ...measure(pcm, channels),
    };
  });
};

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

// Digests from the inspection path before sharing analysis.
const cases = [
  {
    products: makeVariants(1, 3),
    variants: 3,
    report: '066e7271152f7a4bc21030d0f61b9adf20172c9c44fe3ceb2f174b0f99b12172',
    rgba: '451b7c099e1540d4d88a71e9d9498e99719a407585932f629b419eb3e7ad1ee6',
  },
  {
    products: makeVariants(2, 2),
    variants: 2,
    report: '97d3a3c22b0baa9fb0a0fe5331d639bfa3923d46e8f84bfc40505478bba72aec',
    rgba: '085afe6a47aee275a7d552273ac12d9ae09953d93efd45fd83c4613913bcec78',
  },
];

for (const fixture of cases) {
  const { products } = fixture;
  assert.equal(products.length, fixture.variants);
  assert.equal(sha256(JSON.stringify(evaluateSoundQuality(products))), fixture.report);
  const decoded = products.map(() => 0);
  const tracked = products.map((product, index) => ({
    ...product,
    get wav() {
      decoded[index] = decoded[index]! + 1;
      return product.wav;
    },
  }));
  const analyze = mock.fn(loudness.measureLufs);
  const loudnessExport = mock.getter(loudness, 'measureLufs', () => analyze);
  try {
    const sheet = renderSoundInspectSheet(tracked);
    assert.deepEqual(
      decoded,
      products.map(() => 1),
    );
    assert.equal(analyze.mock.callCount(), fixture.variants);
    assert.equal(sha256(sheet.rgba), fixture.rgba);
    assert.equal(sheet.width, 800);
    assert.equal(sheet.height, 520);
    assert.equal(sheet.rgba.length, 800 * 520 * 4);
    let nonZeroAlpha = 0;
    for (let i = 3; i < sheet.rgba.length; i += 4) if (sheet.rgba[i]! > 0) nonZeroAlpha += 1;
    assert.equal(nonZeroAlpha, 800 * 520);
  } finally {
    loudnessExport.mock.restore();
  }
}

console.log('audio sheet test ok');
