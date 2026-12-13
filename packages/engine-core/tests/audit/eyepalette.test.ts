import assert from 'node:assert/strict';
import { compile, source } from '../support/eyeprobe';
import * as toneIndex from '../../src/audit/model/eyeTones';
import { createEyeProfiles } from '../../src/audit/model/eyeAudit';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { hexToOklch } from '../../src/textures/oklch';

const red = source
  .replace('bg = #', 'red = #ff0000; bg = #')
  .replace('fill = dark;', 'fill = red;');
const unique = compile(red);
assert.ok(!unique.ok && unique.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'));
assert.ok(compile(red.replace('#233140', '#ff0000')).ok);
const neutral = compile(source);
assert.ok(neutral.ok);
const product = neutral.products[0]!;
assert.equal(product.kind, 'model');
const { model } = product;
const scene = analyzeSceneGeometry(model.scene, model.textures);
const head = model.scene.nodes['c/a/alpha']!;
assert.ok(head.kind === 'cube');
const box = scene.obbs.find((o) => o.nodeId === head.id)!;
const id = head.faces.north.textureId!;
const tex = model.textures[id]!;
const canvasDetails = ['#ffffff', '#ff0000', '#000000'].map((color, i) => ({
  color,
  id: String(i),
  alpha: 255,
  x: 2 * i,
  y: 0,
  width: 2,
  height: 1,
}));
// Two reversed white/red UVs and one black UV. One white texel remains per copy.
const nodes = { ...model.scene.nodes };
const obbs = [0, 1, 2].map((i) => {
  const nodeId = 'copy' + i;
  nodes[nodeId] = {
    ...head,
    id: nodeId,
    faces: {
      ...head.faces,
      north: { ...head.faces.north, uv: i === 2 ? [4, 0, 6, 1] : [4, 1, 0, 0] },
    },
  };
  return { ...box, nodeId };
});
const profiles = createEyeProfiles(
  {
    ...model,
    scene: { ...model.scene, nodes },
    textures: { [id]: { ...tex, raster: { ...tex.raster!, canvasDetails } } },
    faceRig: {
      ...model.faceRig!,
      eyes: [{ textureId: id, bounds: [0, 0, 6, 1], pixels: [3, 0, 2, 2] }],
    },
  },
  { ...scene, obbs },
);
// The profile must hand off its map iterator without first materializing an array.
const buildProfile = () => {
  const original = toneIndex.indexBodyTones;
  let builds = 0;
  try {
    Object.assign(toneIndex, {
      indexBodyTones(input: Parameters<typeof original>[0]) {
        builds++;
        assert.ok(!Array.isArray(input));
        return original(input);
      },
    });
    const result = profiles.profileFor(box);
    assert.equal(builds, 1);
    return result;
  } finally {
    Object.assign(toneIndex, { indexBodyTones: original });
  }
};
const profile = buildProfile();
assert.ok(!profile.matchesTone(hexToOklch('#ff0000')));
assert.ok(profile.matchesTone(hexToOklch('#ffffff')));
assert.ok(Math.abs(profile.bodyL - hexToOklch('#ffffff').l / 2) < 1e-9);

for (const n of [0, 8, 9, 512]) {
  const tones = Object.freeze(
    Array.from({ length: n }, (_, i) => ({ l: i / n, c: 0.15, h: 360 - (i * 360) / n })),
  );
  const order = [...tones];
  let visits = 0;
  function* values() {
    for (const tone of tones) {
      visits++;
      yield tone;
    }
  }
  const fromStream = toneIndex.indexBodyTones(values());
  const borrowed = toneIndex.indexBodyTones(tones);
  assert.equal(visits, n);
  assert.deepEqual(tones, order);
  for (const sample of [...tones, { l: 0, c: 1, h: 180 }]) {
    assert.equal(fromStream(sample), sample.c === 0.15);
    assert.equal(borrowed(sample), fromStream(sample));
  }
}
