import { indexExpressionSlots } from '../../../src/model/expression';
import assert from 'node:assert/strict';

import { finalizeCompiledModel } from '../../../src/compiler/program/asset/sceneIndex';
import { withinFrameBudget } from '../../../src/compiler/program/asset/budgets';
import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { validateMotionExpressionRefs } from '../../../src/compiler/program/asset/canonicalExpr';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';
import { canonicalRotatePoint } from '../../../src/model/transform';
import { boneTransformMatchesCanonicalFrame } from '../../../src/model/scene';
import { sourceSpan } from '../../../src/project/source/lexer';
import {
  assetBooleanValue,
  assetExactNumber,
  assetNumberValue,
  assetVectorValue,
  type AssetNumberValue,
} from '../../../src/compiler/program/asset/value/contract';
import type {
  AssetSymbolId,
  AssetSymbolKind,
  TypedMotion,
  TypedMotionKey,
  TypedMotionTrack,
} from '../../../src/compiler/program/asset/contract';
import type { AssetExactFrame, AssetSignedAxis } from '../../../src/compiler/program/asset/frame';
import { lowerAssetRigAndMotions } from '../../../src/compiler/program/asset/canonicalRig';
import type { InstantiatedAssetIr, InstantiatedBone } from '../../../src/compiler/program/asset/ir';

const span = sourceSpan('dragon.ashfox', 0, 1);
const axis = (x: -1 | 0 | 1, y: -1 | 0 | 1, z: -1 | 0 | 1): AssetSignedAxis =>
  Object.freeze([x, y, z]);
const frame = (
  origin: readonly [bigint, bigint, bigint],
  xAxis: AssetSignedAxis = axis(1, 0, 0),
  yAxis: AssetSignedAxis = axis(0, 1, 0),
  zAxis: AssetSignedAxis = axis(0, 0, 1),
  determinant: -1 | 1 = 1,
): AssetExactFrame =>
  Object.freeze({
    origin: Object.freeze(origin.map((value) => assetExactNumber(value, 1n, 'unit'))),
    xAxis,
    yAxis,
    zAxis,
    determinant,
  }) as AssetExactFrame;
const number = (value: bigint, unit: 'plain' | 'second' | 'degree' | 'ratio'): AssetNumberValue =>
  assetNumberValue(assetExactNumber(value, 1n, unit));
const secondsValue = (value: bigint) => number(value, 'second') as TypedMotion['duration'];
const fpsValue = (value: bigint) => number(value, 'plain') as TypedMotion['fps'];
const vector = (values: readonly [bigint, bigint, bigint], type: 'vec3<degree>' | 'vec3<ratio>') =>
  assetVectorValue(
    values.map((value) => number(value, type === 'vec3<degree>' ? 'degree' : 'ratio')),
    type,
  ) as TypedMotionKey['value'];
const symbol = (kind: AssetSymbolKind, name: string, key: string): AssetSymbolId =>
  Object.freeze({ modulePath: key.split('\u0000')[0]!, name, kind, key });

const bone = (
  id: string,
  parentId: string | null,
  parentRestFrame: AssetExactFrame = frame([0n, 0n, 0n]),
): InstantiatedBone =>
  Object.freeze({
    id,
    semanticJoint: id,
    parentId,
    parentRestFrame,
    sourcePath: 'dragon/skeleton.ashfox',
    span,
  });

const key = (
  time: bigint,
  value: TypedMotionKey['value'],
  interpolation: 'linear' | 'step' | 'catmullrom' = 'linear',
): TypedMotionKey =>
  Object.freeze({
    time: secondsValue(time),
    curve: {
      kind: interpolation === 'catmullrom' ? ('smooth' as const) : interpolation,
    },
    value,
    interpolation,
    span,
  });

const track = (
  target: string,
  property: 'rotation' | 'scale',
  keyframes: readonly TypedMotionKey[],
): TypedMotionTrack =>
  Object.freeze({
    target,
    property,
    keyframes,
    span,
  });

const motion = (
  keyName: string,
  tracks: readonly TypedMotionTrack[],
): InstantiatedAssetIr['motions'][number] =>
  Object.freeze({
    symbol: symbol('motion', 'idle', keyName),
    sourcePath: 'dragon/motion.ashfox',
    duration: secondsValue(1n),
    fps: fpsValue(24n),
    loop: 'loop',
    restRelative: assetBooleanValue(true),
    tracks,
    rig: symbol('rig-contract', 'DragonRig', 'dragon\u0000rig\u0000DragonRig'),
    layers: [],
    waves: [],
    poses: [],
    poseKeys: [],
    iks: [],
    secondaries: [],
    combat: {},
    cues: [],
    span,
  });

const baseIr = (motions: InstantiatedAssetIr['motions'] = []): InstantiatedAssetIr => {
  const budget = Object.freeze({
    limits: Object.freeze({
      instances: 1024,
      bones: 4096,
      nodes: 16384,
      faces: 65536,
      motionKeys: 65536,
      diagnostics: 256,
    }),
    used: Object.freeze({
      instances: 0,
      bones: 0,
      nodes: 0,
      faces: 0,
      motionKeys: 0,
      diagnostics: 0,
    }),
  });
  const root = bone('root', null);
  const child = bone(
    'child',
    'root',
    frame([0n, 2n, 0n], axis(-1, 0, 0), axis(0, 1, 0), axis(0, 0, 1), -1),
  );
  return Object.freeze({
    asset: symbol('asset', 'dragon', 'dragon\u0000asset\u0000dragon'),
    settings: Object.freeze({ density: number(16n, 'plain'), forward: 'north' }),
    rig: symbol('rig-contract', 'DragonRig', 'dragon\u0000rig\u0000DragonRig'),
    skeleton: symbol('skeleton', 'Adult', 'dragon\u0000skeleton\u0000Adult'),
    bones: Object.freeze([child, root]),
    instances: Object.freeze([]),
    surfaces: Object.freeze([]),
    connections: Object.freeze([]),
    motions: Object.freeze(motions),
    budget,
  });
};

const validMotionA = motion('pkg-a\u0000motion\u0000idle', [
  track('child', 'scale', [
    key(0n, vector([1n, 1n, 1n], 'vec3<ratio>')),
    key(1n, vector([2n, 1n, 1n], 'vec3<ratio>')),
  ]),
  track('root', 'rotation', [
    key(0n, vector([0n, 0n, 0n], 'vec3<degree>')),
    key(1n, vector([10n, 0n, 0n], 'vec3<degree>')),
  ]),
]);
const validMotionB = motion('pkg-b\u0000motion\u0000idle', [
  track('root', 'rotation', [key(0n, vector([0n, 0n, 0n], 'vec3<degree>'))]),
]);

const valid = lowerAssetRigAndMotions(baseIr([validMotionB, validMotionA]));
assert.equal(valid.ok, true, valid.ok ? '' : valid.diagnostics.map((item) => item.code).join(', '));
if (valid.ok) {
  assert.deepEqual(valid.roots, ['root']);
  assert.deepEqual(
    valid.bones.map((item) => item.id),
    ['child', 'root'],
  );
  const child = valid.bones.find((item) => item.id === 'child')!;
  assert.equal(child.parentId, 'root');
  assert.deepEqual(child.transform.scale, [-1, 1, 1]);
  assert.equal(boneTransformMatchesCanonicalFrame(child), true);
  assert.equal(Object.keys(valid.animations).length, 2);
  const clips = Object.values(valid.animations);
  assert.notEqual(clips[0]!.id, clips[1]!.id);
  const rotation = clips
    .flatMap((clip) => Object.values(clip.channels))
    .find((item) => item.property === 'rotation' && item.keys.length === 2)!;
  assert.equal(rotation.rotationSpace, 'bone');
  assert.deepEqual(rotation.keys[1]!.value, [10, 0, 0]);
  const scale = clips
    .flatMap((clip) => Object.values(clip.channels))
    .find((item) => item.property === 'scale')!;
  assert.deepEqual(scale.keys[1]!.value, [2, 1, 1]);
  assert.equal(Object.isFrozen(valid), true);
  assert.equal(Object.isFrozen(valid.bones), true);
  assert.equal(Object.isFrozen(child.transform), true);
  assert.equal(Object.isFrozen(child.transform.pivot), true);
  assert.equal(Object.isFrozen(child.canonicalFrame), true);
  assert.equal(Object.isFrozen(clips[0]!.channels), true);
  assert.equal(Object.isFrozen(rotation.keys), true);
  assert.equal(Object.isFrozen(rotation.keys[0]!.value), true);
}

// Finalization must use the same first occurrence for parent and hitzone lookups.
{
  assert.ok(valid.ok);
  const child = valid.bones.find((node) => node.id === 'child')!;
  const root = valid.bones.find((node) => node.id === 'root')!;
  const rig = [
    { ...child, name: 'wing' },
    { ...root, name: 'child' },
  ];
  const zone = { id: 'body', bone: 'child', shape: 'box', multiplier: 2, tag: 'body' } as const;
  const named = { ...zone, id: 'tip', bone: 'wing' };
  const finalize = (
    hitzones: InstantiatedAssetIr['hitzones'],
    geometry: Parameters<typeof finalizeCompiledModel>[2] = [],
  ) =>
    finalizeCompiledModel(
      { ...baseIr(), hitzones },
      rig,
      geometry,
      valid.roots,
      {},
      [],
      [16, 16],
      {
        packageName: 'dragon',
        path: 'dragon.ashfox',
        span,
      },
      new Map(),
    );

  for (const zones of [undefined, []]) {
    const empty = finalize(zones);
    assert.ok(empty.ok);
    assert.equal('hitzones' in empty.model, false);
  }
  const resolved = finalize([
    { ...zone, span },
    { ...named, span },
  ]);
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.model.hitzones, [zone, { ...named, bone: 'child' }]);

  const invalid = finalize(
    [
      { ...named, span },
      { ...zone, bone: 'missing', span },
    ],
    [{ ...child, kind: 'locator', name: 'marker', parentId: 'absent' }],
  );
  assert.ok(!invalid.ok);
  assert.deepEqual(
    invalid.diagnostics.map(({ code, message }) => [code, message]),
    [
      ['asset.canonical-node-duplicate', 'Canonical node id "child" is duplicated.'],
      ['asset.canonical-parent', 'Canonical node "child" requires an existing bone parent.'],
      ['asset.invalid-hitzone-bone', 'Hitzone "body" references missing bone "missing".'],
    ],
  );
}

const reversed = lowerAssetRigAndMotions({
  ...baseIr([validMotionA, validMotionB]),
  bones: [...baseIr().bones].reverse(),
});
assert.deepEqual(reversed, valid);

// A final mode change requires sampling even when the rotation itself is small.
const lowerRotation = (keys: readonly TypedMotionKey[]) =>
  lowerAssetRigAndMotions(
    baseIr([motion('rotation\u0000motion\u0000idle', [track('root', 'rotation', keys)])]),
  );

const firstStep = key(0n, vector([0n, 0n, 0n], 'vec3<degree>'), 'step');
const endRotation = vector([10n, 0n, 0n], 'vec3<degree>');
const mixed = lowerRotation([firstStep, key(1n, endRotation, 'linear')]);
assert.ok(mixed.ok, mixed.ok ? '' : JSON.stringify(mixed.diagnostics));
const sampled = Object.values(Object.values(mixed.animations)[0]!.channels)[0]!.keys;
assert.deepEqual(
  sampled.map((item) => item.timeSeconds),
  [0, 1],
);
assert.ok(sampled.every((item) => item.quaternion !== undefined));

let modeReads = 0;
const uniform = lowerRotation([
  firstStep,
  {
    ...key(1n, endRotation, 'step'),
    get interpolation() {
      modeReads += 1;
      return 'step' as const;
    },
  },
]);
assert.ok(uniform.ok);
// One read for selection and one for validation and copying.
assert.equal(modeReads, 2);
const preserved = Object.values(Object.values(uniform.animations)[0]!.channels)[0]!.keys;
assert.ok(preserved.every((item) => item.quaternion === undefined));
assert.deepEqual(
  preserved.map((item) => item.interpolation),
  ['step', 'step'],
);

const empty = lowerRotation([]);
assert.ok(!empty.ok);
assert.deepEqual(
  empty.diagnostics.map((item) => item.code),
  ['asset.motion-keys'],
);

const duplicateClip = lowerAssetRigAndMotions(baseIr([validMotionA, validMotionA]));
assert.equal(duplicateClip.ok, false);
if (!duplicateClip.ok)
  assert.ok(duplicateClip.diagnostics.some((item) => item.code === 'asset.duplicate-clip-id'));

const cycle = lowerAssetRigAndMotions({
  ...baseIr(),
  bones: [bone('root', 'child'), bone('child', 'root')],
});
assert.equal(cycle.ok, false);
if (!cycle.ok) assert.ok(cycle.diagnostics.some((item) => item.code === 'asset.bone-cycle'));

const unsafeTime = secondsValue(1n << 60n);
const unsafeMotion = Object.freeze({
  ...validMotionB,
  tracks: Object.freeze([
    track('root', 'rotation', [
      Object.freeze({
        ...key(0n, vector([0n, 0n, 0n], 'vec3<degree>')),
        time: unsafeTime,
      }),
    ]),
  ]),
});
const unsafe = lowerAssetRigAndMotions(baseIr([unsafeMotion]));
assert.equal(unsafe.ok, false);
if (!unsafe.ok)
  assert.ok(unsafe.diagnostics.some((item) => item.code === 'asset.value.unsafe-number'));

const zeroScale = lowerAssetRigAndMotions(
  baseIr([
    motion('pkg-zero\u0000motion\u0000scale', [
      track('child', 'scale', [key(0n, vector([0n, 1n, 1n], 'vec3<ratio>'))]),
    ]),
  ]),
);
assert.equal(zeroScale.ok, false);
if (!zeroScale.ok)
  assert.ok(zeroScale.diagnostics.some((item) => item.code === 'asset.motion-scale'));

const missingTarget = lowerAssetRigAndMotions(
  baseIr([
    motion('pkg-missing\u0000motion\u0000target', [
      track('missing', 'rotation', [key(0n, vector([0n, 0n, 0n], 'vec3<degree>'))]),
    ]),
  ]),
);
assert.equal(missingTarget.ok, false);
if (!missingTarget.ok)
  assert.ok(missingTarget.diagnostics.some((item) => item.code === 'asset.motion-target-missing'));

// Non-zero ancestors, rotation and reflection must agree with parent-frame composition.
const nested = lowerAssetRigAndMotions({
  ...baseIr(),
  bones: [
    bone('grandchild', 'child', frame([5n, 6n, 7n])),
    bone('child', 'root', frame([2n, 3n, 4n], axis(-1, 0, 0), axis(0, 1, 0), axis(0, 0, 1), -1)),
    bone('root', null, frame([10n, 20n, 30n], axis(0, 1, 0), axis(-1, 0, 0), axis(0, 0, 1))),
  ],
});
assert.ok(nested.ok);
if (nested.ok) {
  const nodes = new Map(nested.bones.map((node) => [node.id, node]));
  const worldOrigin = (id: string): readonly [number, number, number] => {
    const chain = [];
    let node = nodes.get(id)!;
    while (true) {
      chain.push(node);
      if (!node.parentId) break;
      node = nodes.get(node.parentId)!;
    }
    let point: readonly [number, number, number] = [0, 0, 0];
    for (const owner of chain) {
      const parent = owner.parentId ? nodes.get(owner.parentId)! : null;
      const rotated = canonicalRotatePoint(
        [
          point[0] * owner.transform.scale[0],
          point[1] * owner.transform.scale[1],
          point[2] * owner.transform.scale[2],
        ],
        owner.transform.rotation,
      );
      point = [0, 1, 2].map(
        (index) =>
          rotated[index]! + owner.transform.pivot[index]! - (parent?.transform.pivot[index] ?? 0),
      ) as [number, number, number];
    }
    return point;
  };
  for (const [id, expected] of [
    ['root', [10, 20, 30]],
    ['child', [7, 22, 34]],
    ['grandchild', [1, 17, 41]],
  ] as const) {
    const actual = worldOrigin(id);
    actual.forEach((value, index) =>
      assert.ok(Math.abs(value - expected[index]!) < 1e-9, `${id} world origin is wrong`),
    );
  }
}

// One exact tick above 300 frames is lost if duration is converted to a double first.
const ticks = 10n ** 18n;
const fpsLimit = assetExactNumber(240n, 1n, 'plain');
assert.ok(withinFrameBudget(assetExactNumber(5n, 4n, 'second'), fpsLimit));
assert.equal(
  withinFrameBudget(assetExactNumber(5n * ticks + 1n, 4n * ticks, 'second'), fpsLimit),
  false,
);

for (const [seconds, fps, hirError, canonicalError] of [
  [3, 100, null, null],
  [7, 43, 'asset.motion-frame-limit', 'asset.motion-frame-limit'],
  [1, 240, null, null],
  [1, 241, 'asset.invalid-motion-fps', 'asset.value.out-of-range'],
  [1, 0, 'asset.invalid-motion-fps', 'asset.value.out-of-range'],
] as const) {
  const source = VALID_ASSET_SOURCE.replace(
    '  settings',
    `
  export motion idle : CreatureRig {
    duration = ${seconds}s; fps = ${fps}; loop = loop;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) linear; }
  }
  settings`,
  );
  const resolved = resolveWorkspaceEntryCompilation(validAssetWorkspace(source), {
    packageName: 'wolf',
    entryName: 'wolf',
  });
  assert.ok(resolved.ok, resolved.ok ? '' : JSON.stringify(resolved.diagnostics));
  const hir = buildAssetHir(resolved.value.closure);
  const lowered = lowerAssetRigAndMotions(
    baseIr([
      {
        ...validMotionB,
        duration: secondsValue(BigInt(seconds)),
        fps: fpsValue(BigInt(fps)),
      },
    ]),
  );
  assert.deepEqual(hir.ok ? [] : hir.diagnostics.map((d) => d.code), hirError ? [hirError] : []);
  assert.deepEqual(
    lowered.ok ? [] : lowered.diagnostics.map((d) => d.code),
    canonicalError ? [canonicalError] : [],
  );
}

if (valid.ok) {
  const node = {
    ...valid.bones[0]!,
    tags: ['expression-variant', 'expression-slot:eyes', 'expression:open'],
  };
  const entries = Array.from({ length: 257 }, (_, index) => ({
    variant: `missing${index}`,
    aperture: null,
    startTime: secondsValue(0n),
    endTime: null,
    span: sourceSpan('x'.repeat(257), index, index + 1),
  }));
  const schedule = { slot: 'eyes', entries, span };
  const unknown = { ...schedule, slot: 'unknown' };
  const validate = (expressions: NonNullable<TypedMotion['expressions']>) =>
    validateMotionExpressionRefs(
      baseIr([{ ...validMotionA, expressions }]),
      indexExpressionSlots([node]),
    );
  assert.deepEqual(validate([{ ...schedule, entries: [{ ...entries[0]!, variant: 'open' }] }]), []);
  const missing = validate([schedule]);
  assert.equal(missing.length, 256);
  assert.equal(missing[255]!.code, 'asset.invalid-expression-variant');
  assert.equal(missing[255]!.path, validMotionA.sourcePath);
  assert.equal(missing[255]!.span, entries[255]!.span);
  const mixed = validate([unknown, schedule, unknown]);
  assert.equal(mixed.length, 256);
  assert.equal(mixed[0]!.code, 'asset.invalid-expression-slot');
  assert.equal(mixed[255]!.span, entries[254]!.span);
}

console.log('canonical rig and motion lowering ok');
