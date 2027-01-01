import assert from 'node:assert/strict';
import { srgbChannelToLinear } from '@ashfox/internal-contracts';
import { finalizeContactVisibility } from '../../src/compiler/structure/mesh/lighting';
import {
  linearLuminance,
  readArtDirectionContract,
  serializeArtDirectionContract,
  validateArtDirectionMaterial,
} from '../../../../packages/library/sdk/spec/artDirection.ts';

// 1. Canonical round trip, sRGB decoding, contact visibility and luminance order.
import { testArtDirection } from '../support/look';
const wire = serializeArtDirectionContract(testArtDirection);
const p = readArtDirectionContract(JSON.parse(wire));
assert.equal(serializeArtDirectionContract(p), wire);
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} ${b}`);
[0, 128 / 255, 1].forEach((v, i) => near(srgbChannelToLinear(v), [0, 0.21586050011389926, 1][i]!));
[0, 0.5, 1].forEach((v, i) => near(finalizeContactVisibility(v), [1, 0.5, 0.35][i]!));
assert.ok(linearLuminance([0.1, 0.1, 0.1]) < linearLuminance([0.4, 0.4, 0.4]));

// 2. Fail-closed negative cases: missing/nonfinite fields and bounds.
const base = JSON.parse(wire);
const stylized = structuredClone(base);
stylized.atmosphere.clearAirM = 2;
stylized.palette[3].roughness = 0.15;
stylized.palette[3].albedoLinear = [0.01, 0.9, 1];
stylized.luminanceBands.roads.min = 0.2;
assert.deepEqual(readArtDirectionContract(stylized), stylized);
const bad: readonly [(d: typeof base) => void, RegExp][] = [
  [(d) => void delete d.atmosphere, /missing required field/],
  [(d) => void delete d.contact, /missing required field/],
  [(d) => void (d.luminanceBands.terrain = { min: 0.3, max: 0.2 }), /inverted/],
  [(d) => void (d.luminanceTolerance = 1.05), /luminanceTolerance/],
  [(d) => void Object.assign(d.areaMasks, { primary: 0.1, accent: 0.7 }), /areaMasks\.primary/],
  [(d) => void (d.atmosphere.clearAirM = -1), /clearAirM/],
  [(d) => void (d.atmosphere.mediaKind = 'clear'), /must be empty/],
  [(d) => void (d.atmosphere.layers[1].baseHeightM = 100), /vertical gap/],
  [(d) => void (d.palette[0].id = d.palette[1].id), /index\/id error/],
  [(d) => void (d.palette[0].coat = 0.1), /coat must be 0/],
  [(d) => void (d.palette[0].albedoLinear = [-0.02, 0.1, 0.1]), /albedoLinear/],
  [(d) => void (d.palette[12].albedoLinear = [1.1, 0.5, 0.4]), /albedoLinear/],
  [(d) => void (d.palette[3].roughness = -0.5), /roughness/],
  [(d) => void (d.palette[3].roughness = 1.01), /roughness/],
  [(d) => void (d.extra = 1), /unknown field/],
];
for (const [mutate, pattern] of bad) {
  const doc = structuredClone(base);
  mutate(doc);
  assert.throws(() => readArtDirectionContract(doc), pattern);
}
assert.throws(
  () =>
    validateArtDirectionMaterial({
      ...testArtDirection.palette[15],
      metallic: 0.5,
      albedoLinear: [0.9, 0.9, 0.9],
      coat: 0.2,
      surfaceState: 'dry',
    }),
  /coat must be 0/,
);
console.log(`artdirection: contract, wire vectors and ${bad.length + 1} negative cases ok`);
