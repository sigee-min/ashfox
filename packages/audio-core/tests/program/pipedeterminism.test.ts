import assert from 'node:assert/strict';
import { compileSoundSource } from '../../src';
import { decodeWavMono } from '../../src/auditMetrics';
import { fixture, native } from './fixture';

const pipeSource = (pitch: number): string => {
  const base = fixture();
  const duration = 0.1;
  const sequence = base.sequences[0]!;
  return native({
    ...base,
    duration,
    channels: 2,
    voices: [{ ...base.voices[0], source: { kind: 'waveguide', model: 'pipe', pitch } }],
    sequences: [{ ...sequence, steps: [{ ...sequence.steps[0]!, duration }] }],
  });
};

const originalValue = process.env.JK;
try {
  for (const pitch of [220, 660]) {
    const source = pipeSource(pitch);
    delete process.env.JK;
    const baseline = compileSoundSource(source, 'pipe.ashfox');
    assert.equal(baseline.length, 2);
    for (const product of baseline) {
      assert.equal(product.frames, 4800);
      assert.equal(product.channels, 2);
      assert.ok(decodeWavMono(product.wav, product.channels).some((sample) => sample !== 0));
    }

    for (const value of ['0', 'invalid']) {
      process.env.JK = value;
      const actual = compileSoundSource(source, 'pipe.ashfox');
      assert.equal(actual.length, baseline.length);
      for (const [index, product] of baseline.entries()) {
        assert.equal(
          Buffer.compare(actual[index]!.wav, product.wav),
          0,
          `Pipe WAV should match at ${pitch} Hz for variant ${index} with JK=${value}`,
        );
      }
    }
  }
} finally {
  if (originalValue === undefined) delete process.env.JK;
  else process.env.JK = originalValue;
}
