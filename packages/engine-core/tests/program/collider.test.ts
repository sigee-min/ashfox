import assert from 'node:assert/strict';
import { computeModelColliders, generateAllRuntimeSdks } from '../../src';
import type { PlayableCollider } from '../../src/compiler/structure/contract';
import {
  clearCellsToWorld,
  mergeCoplanarColliders,
  mergeInteriorColliders,
  type InteriorColliderInput,
} from '../../src/compiler/structure/meta/colliderMerge';
import type { Vec3 } from '../../src/model/identity';
import { eyeFace, eyePalette, wideEyeStamp } from '../support/eyes';
import { compileDemoModel, minimalModel } from './asset/fixture';

const modelSource = (profile: 'creature' | 'prop' | 'block', cubes: string): string =>
  minimalModel({
    settings: `density = 16; forward = north; profile = ${profile};`,
    contractCharts: 'chart body { layout = box; coverage = opaque; }',
    textureBody: `background = bg; background_alpha = 255;
      palette { ${profile === 'creature' ? eyePalette : ''} bg = #333333; stone = (#666666, #888888, #aaaaaa); }
      ${profile === 'creature' ? wideEyeStamp : ''}
      chart body { layout = box; fill = stone; ${profile === 'creature' ? eyeFace(0, 10) : ''} }`,
    geometry: cubes,
  });

// 1. Creature profile emits a capsule collider + root AABB and hooks document attaches it.
const creatureRes = compileDemoModel(
  modelSource(
    'creature',
    'cube torso { at = (-4u, 0u, -4u); size = (8u, 24u, 8u); surface = skin.body; }',
  ),
);
assert.equal(creatureRes.ok, true, creatureRes.ok ? '' : JSON.stringify(creatureRes.diagnostics));
if (creatureRes.ok && creatureRes.products[0]?.kind === 'model') {
  const prod = creatureRes.products[0];
  const col = computeModelColliders(prod.model);
  assert.equal(col.profile, 'creature');
  assert.deepEqual(col.aabb.min, [-0.25, 0, -0.25]);
  assert.deepEqual(col.aabb.max, [0.25, 1.5, 0.25]);
  assert.equal(col.colliders.length, 1);
  const cap = col.colliders[0]!;
  assert.ok(
    cap.shape === 'capsule' && cap.axis === 'y' && cap.radius === 0.25 && cap.height === 1.5,
  );
  assert.deepEqual(cap.center, [0, 0.75, 0]);
  assert.deepEqual(prod.hooks?.colliders, col);
}

// 2. Prop profile with separated geometry parts emits distinct tight box colliders + root AABB.
const propRes = compileDemoModel(
  modelSource(
    'prop',
    'cube leg_l { at = (-8u, 0u, -2u); size = (2u, 12u, 4u); surface = skin.body; }\ncube leg_r { at = (6u, 0u, -2u); size = (2u, 12u, 4u); surface = skin.body; }',
  ),
);
assert.equal(propRes.ok, true, propRes.ok ? '' : JSON.stringify(propRes.diagnostics));
if (propRes.ok && propRes.products[0]?.kind === 'model') {
  const col = computeModelColliders(propRes.products[0].model);
  assert.equal(col.profile, 'prop');
  assert.equal(col.colliders.length, 2);
  assert.ok(col.colliders.every((c) => c.shape === 'box'));
  assert.deepEqual(col.aabb.min, [-0.5, 0, -0.125]);
  assert.deepEqual(col.aabb.max, [0.5, 0.75, 0.125]);
}

// 3. TS / C# / GDScript SDKs include collider schema definitions.
const sdks = generateAllRuntimeSdks();
assert.match(sdks.three[0]!.content, /export interface AshfoxColliderSet/);
assert.match(sdks.three[0]!.content, /export type AshfoxCollider/);
assert.match(
  sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content,
  /public sealed class AshfoxColliderSet/,
);
assert.match(
  sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content,
  /hooks_doc\.get\("colliders"/,
);

// 4. Indexed structure & interior collider merging and O(n log n) spatial query scaling.
{
  const box = (
    from: Vec3,
    to: Vec3,
    material: PlayableCollider['material'] = 'stone',
  ): PlayableCollider => ({
    from,
    to,
    material,
  });
  const interior = (boxes: readonly PlayableCollider[], prop = false): InteriorColliderInput[] =>
    boxes.map((collider, i) => ({
      ...collider,
      roomIndex: 0,
      id: prop ? `prop:${i}` : `piece_${i}`,
      tag: 'bench',
    }));
  const corner = box([0, 0, 0], [1, 1, 1]);
  const xWing = box([1, 0, 0], [3, 1, 1]);
  const zWing = box([0, 0, 1], [1, 1, 3]);
  assert.deepEqual(mergeCoplanarColliders([corner, xWing, zWing]), [
    box([0, 0, 0], [3, 1, 1]),
    zWing,
  ]);
  assert.deepEqual(mergeInteriorColliders(interior([corner, xWing, zWing]), []), [
    box([0, 0, 0], [1, 1, 3]),
    xWing,
  ]);
  assert.deepEqual(
    mergeCoplanarColliders([
      box([0, 0, 0], [2, 1, 1]),
      box([0, 0, 1], [1, 1, 2]),
      box([1, 0, 1], [2, 1, 2]),
    ]),
    [box([0, 0, 0], [2, 1, 2])],
  );
  assert.deepEqual(mergeCoplanarColliders([corner, box([1.000005, 0.000005, 0], [2, 1, 1])]), [
    box([0, 0, 0], [2, 1, 1]),
  ]);
  const chain = Array.from({ length: 8 }, (_, x) => box([x, 0, 0], [x + 1, 1, 1]));
  assert.deepEqual(mergeInteriorColliders(interior(chain), []), [box([0, 0, 0], [8, 1, 1])]);
  assert.deepEqual(
    mergeInteriorColliders(
      interior(
        [
          box([0, 0, 0], [0.25, 1, 0.25]),
          box([0.5, 0, 0], [0.75, 1, 0.5], 'metal'),
          box([0.25, 0, 0], [0.5, 1, 0.5], 'wood'),
        ],
        true,
      ),
      [],
    ),
    [box([0, 0, 0], [0.75, 1, 0.5], 'wood')],
  );
  const clear = clearCellsToWorld([[0, 0, 0]], 0.5, 0.5);
  const diagonal = (y: number): PlayableCollider[] => [
    box([-1, y, -0.5], [-0.5, y + 1, 0]),
    box([-0.5, y, -1], [0, y + 1, -0.5]),
  ];
  assert.deepEqual(mergeInteriorColliders(interior(diagonal(1.5), true), clear), diagonal(1.5));
  assert.deepEqual(mergeInteriorColliders(interior(diagonal(2), true), clear), [
    box([-1, 2, -1], [0, 3, 0]),
  ]);
  const watched = (coords: Vec3, reads: { count: number }): Vec3 => {
    const tuple: [number, number, number] = [...coords];
    for (const axis of [0, 1, 2] as const) {
      Object.defineProperty(tuple, axis, {
        get: () => {
          reads.count += 1;
          if (reads.count > 2_000_000) throw new Error('Spatial query exceeded its read budget');
          return coords[axis];
        },
      });
    }
    return tuple;
  };
  const measure = (side: number) => {
    const bounds = { count: 0 },
      walk = { count: 0 };
    const cells: Vec3[] = [],
      pieces: PlayableCollider[] = [],
      expected: PlayableCollider[] = [];
    for (let z = 0; z < side * 4; z += 4)
      for (let x = 0; x < side * 4; x += 4) {
        pieces.push(box(watched([x, 0, z], bounds), watched([x + 1, 1, z + 1], bounds)));
        pieces.push(box(watched([x + 1, 0, z], bounds), watched([x + 2, 1, z + 1], bounds)));
        expected.push(box([x, 0, z], [x + 2, 1, z + 1]));
        cells.push(watched([x + 3, 0, z + 2], walk));
      }
    const coplanar = mergeCoplanarColliders(pieces);
    const coplanarReads = bounds.count;
    bounds.count = 0;
    const inside = mergeInteriorColliders(interior(pieces), cells);
    assert.deepEqual(coplanar, expected);
    assert.deepEqual(inside, expected);
    return { coplanar: coplanarReads, interior: bounds.count, walkway: walk.count };
  };
  const small = measure(12),
    large = measure(24);
  for (const metric of ['coplanar', 'interior', 'walkway'] as const) {
    assert.ok(
      small[metric] > 0 && large[metric] < small[metric] * 7,
      `${metric}: ${small[metric]} -> ${large[metric]}`,
    );
  }
}

console.log('automatic model physics collider tests ok');
