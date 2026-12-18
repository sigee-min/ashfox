import assert from 'node:assert/strict';
import { declSpec, execSpec } from '../../src/project/program/syntax/domainFields';
import { SPRITE_PIXEL_KEYS, spriteSchemas } from '../../src/project/sprite/schema';
import { PIXEL_KEYS } from '../../src/project/sprite/sourceTile';
import { readSpriteDocument } from '../../src/project/sprite/read';
import { parseStructureSource } from '../../src/project/structure/parse';
import { STRUCTURE_OP_KINDS } from '../../src/project/structure/ops';

// 1. Schema completeness & derived pixel keys
assert.equal(PIXEL_KEYS, SPRITE_PIXEL_KEYS);
for (const expectedKey of [
  'at',
  'size',
  'radius',
  'period',
  'width',
  'inset',
  'feather',
  'canvas',
  'slice',
]) {
  assert.ok(SPRITE_PIXEL_KEYS.has(expectedKey), `missing derived pixel key ${expectedKey}`);
}
for (const key of [
  'part',
  'fill',
  'shape',
  'outline',
  'pattern',
  'erase',
  'stripe',
  'brick',
  'voronoi',
  'rect',
]) {
  assert.ok(Object.hasOwn(spriteSchemas, key), `missing sprite schema ${key}`);
}
for (const op of [
  'set',
  'carve',
  'box',
  'hollow',
  'walls',
  'frame',
  'place',
  'limb',
  'canopy',
  'weathering',
]) {
  assert.ok(STRUCTURE_OP_KINDS.has(op), `missing structure op ${op}`);
}

// 2. declSpec schema uniqueness, defaults, renaming, and bounded walk
const sample = declSpec<number | undefined, { readonly scale: number }>(
  'test.sample',
  {
    req: { read: (v, c) => (v ?? 0) * c.scale },
    opt_val: { optional: true, default: 7, as: 'optVal', read: (v) => v ?? 0 },
    omitted: { optional: true, read: (v) => v },
  },
  { extra: { kind: 'demo' } },
);
assert.deepEqual(Object.keys(sample.schema.fields), ['req', 'opt_val', 'omitted']);
assert.deepEqual(
  execSpec(sample, (k) => (k === 'req' ? 3 : undefined), { scale: 2 }),
  { kind: 'demo', req: 6, optVal: 7 },
);

// 3. Rejection of unsupported combinations across sprite, structure, and world
assert.throws(
  () =>
    readSpriteDocument(
      {
        masks: [],
        materials: [{ id: 'base', ramp: { mode: 'auto', base: '#808080', preset: 'stone' } }],
        item: {
          id: 'bad_stripe',
          profile: 'icon',
          layers: [
            {
              id: 'bg',
              op: 'fill',
              material: 'base',
              pattern: { kind: 'stripe', axis: 'x', period: 4, width: 4 },
            },
          ],
        },
      },
      'bad.ashfox',
    ),
  /integer 1\.\.3/,
);

assert.throws(
  () =>
    parseStructureSource(
      `ashfox 1 structure bad {
  weathering { ground_moss { rate = 2; target = stone; into = stone; } }
}`,
      'bad.ashfox',
    ),
  /rate 0\.\.1/,
);

console.log('declaration engine schema completeness and rejection tests ok');
