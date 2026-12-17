import assert from 'node:assert/strict';
import { planMotionExpressions } from '../../../src/compiler/program/asset/canonicalExpr';
import {
  evalOptionalScalar,
  type HirIssue,
  type ScalarCandidates,
} from '../../../src/compiler/program/asset/hirValues';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import { InstantiationLedger } from '../../../src/compiler/program/asset/instantiatePlan';
import type { ProgramExpr } from '../../../src/project/program/syntax/contract';
import { sourceSpan } from '../../../src/project/source/lexer';
import {
  buildExpressionVariantPlanes,
  planExpressionChannels,
  indexExpressionSlots,
} from '../../../src/model/expression';
import { compileCreature, diagnosticCodes } from '../../animation/authorfixture';
import { compileWorkspace, rig, root } from './parserfixture';

const rotation = (degrees: number) => `(${degrees}deg, 0deg, 0deg)`;
const track = (degrees: number) =>
  `track chest.rotation { key 0s = ${rotation(degrees)} linear; key 1s = ${rotation(degrees)} step; }`;
const entry = (degrees: number) => `chest.rotation = ${rotation(degrees)};`;
const sourceWith = (body: string) =>
  rig.replace('    track chest.rotation', `${body}\n    track chest.rotation`);

const valid = compileWorkspace(root, {
  rig: sourceWith(`
    layer first : override { ${track(1)} }
    layer second : additive { ${track(2)} }
    pose start { ${entry(1)} root.rotation = ${rotation(3)}; root.scale = (1, 1, 1); }
    pose end { ${entry(2)} }
  `),
});
assert.ok(valid.ok, valid.ok ? '' : valid.diagnostics.map((d) => d.message).join('\n'));

for (const [body, duplicate] of [
  [`layer first : override { ${track(1)} ${track(2)} }`, track(2)],
  [`pose start { ${entry(1)} root.rotation = ${rotation(3)}; ${entry(2)} }`, entry(2)],
  [track(1), 'track chest.rotation {\n'],
]) {
  const source = sourceWith(body);
  const result = compileWorkspace(root, { rig: source });
  assert.ok(!result.ok, body);
  assert.deepEqual(
    result.diagnostics.map(({ code, path, span }) => [code, path, span.start.offset]),
    [['asset.duplicate-motion-track', 'dragon/rig.ashfox', source.indexOf(duplicate)]],
  );
}

const scalePose = (value: string) => `pose prismBloom { root.scale = ${value}; }`;
const scaleTrack = (value: string) =>
  `track root.scale { key 0s = ${value} linear; key 1s = (1, 1, 1) step; }`;

for (const value of ['(1, 0, 1)', '(1, -1, 1)', '(0, 2, 1)', '(1, 2, -0.5)']) {
  for (const channel of [scalePose, scaleTrack]) {
    const source = sourceWith(channel(value));
    const result = compileWorkspace(root, { rig: source });
    assert.ok(!result.ok, channel(value));
    // Tuple spans run from the first component through the closing parenthesis.
    const start = source.indexOf(value);
    assert.deepEqual(
      result.diagnostics.map(({ code, path, span }) => [
        code,
        path,
        span.start.offset,
        span.end.offset,
      ]),
      [['asset.invalid-motion-scale', 'dragon/rig.ashfox', start + 1, start + value.length]],
    );
  }
}

const ratio = '(0.125, 1, 2)';
const scaled = compileWorkspace(root, {
  rig: sourceWith(`${scalePose(ratio)} ${scaleTrack(ratio)}`),
});
assert.ok(scaled.ok, scaled.ok ? '' : scaled.diagnostics.map((d) => d.message).join('\n'));
const [motion] = Object.values(scaled.hir.motions);
const poseScale = motion.poses.find((pose) => pose.id === 'prismBloom')?.entries[0].value;
assert.equal(poseScale?.type, 'vec3<ratio>');
assert.deepEqual(
  poseScale,
  motion.tracks.find((track) => track.property === 'scale')?.keyframes[0].value,
);

const makePlanes = (slotId: string, placement: 'front' | 'lateral_pair' = 'front') =>
  buildExpressionVariantPlanes(
    {
      slotId,
      placement,
      parentId: null,
      origin: [0, 0, 0],
      size: [1, 1],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      pivot: [0, 0, 0],
      visible: true,
    },
    ['clear', 'glowing'].map((variant) => ({
      variant,
      textureId: variant,
      coverageId: variant,
      uv: [0, 0, 1, 1] as const,
    })),
  );
const compileExpressionChannels = (
  specs: Parameters<typeof planExpressionChannels>[0],
  slots: Parameters<typeof planExpressionChannels>[1],
  duration?: number,
  clip?: string,
) => {
  const plan = planExpressionChannels(
    specs,
    slots,
    new InstantiationLedger(() => assert.fail()).snapshot().limits.motionKeys,
    duration,
    clip,
  );
  assert.ok(plan.ok);
  return plan.emit();
};
const planes = makePlanes('prism');
const visibility = compileExpressionChannels(
  [{ slot: 'prism', entries: [{ startTime: 0.5, endTime: null, variant: 'glowing' }], paired: [] }],
  indexExpressionSlots(planes),
);
assert.deepEqual(
  Object.values(visibility).map((channel) => channel.keys.map((key) => key.value)),
  [
    [
      [1, 1, 1],
      [0, 0, 0],
    ],
    [
      [0, 0, 0],
      [1, 1, 1],
    ],
  ],
);

const matchingWork = (size: number) => {
  const ids = Array.from({ length: size }, (_, i) => 'rig/' + i + '/prism');
  const index = indexExpressionSlots(ids.flatMap((id) => makePlanes(id)));
  const entries = [{ startTime: 0, endTime: null, variant: 'clear' }];
  const specs = ids.map((slot) => ({ slot, entries, paired: entries }));
  let visits = 0;
  const slots = {
    get(name: string) {
      const matches = index.get(name);
      visits += 1 + (matches?.length ?? 0);
      return matches;
    },
  };
  for (const clip of ['one', 'two']) {
    const channels = compileExpressionChannels(specs, slots, 1, clip);
    assert.equal(Object.keys(channels).length, 2 * size);
  }
  assert.deepEqual(
    index.get('prism')?.map((slot) => slot.id),
    ids,
  );
  assert.deepEqual(index.get('1/prism'), index.get('rig/1/prism'));
  assert.equal(index.get('missing'), undefined);
  return visits;
};
assert.deepEqual([32, 64].map(matchingWork), [128, 256]);

const timelineSorts = (size: number, differentRest: boolean, stagger: boolean) => {
  const nodes = Array.from({ length: size }, (_, i) =>
    makePlanes('rig/' + i + '/prism', 'lateral_pair'),
  ).flatMap((pair, i) =>
    differentRest && i === 0
      ? pair.map((plane, j) => ({
          ...plane,
          transform: { ...plane.transform, scale: pair[(j + 2) % 4]!.transform.scale },
        }))
      : pair,
  );
  const entries = [
    { startTime: 0.5, endTime: 0.75, variant: 'clear' },
    { startTime: 0.5, endTime: 0.75, variant: 'glowing' },
  ];
  const paired = stagger ? entries.map((e) => ({ ...e, startTime: 0.625, endTime: 1 })) : entries;
  const slots = indexExpressionSlots(nodes);
  let sorts = 0;
  const original = Array.prototype.sort;
  Array.prototype.sort = function <T>(this: T[], compare?: (a: T, b: T) => number) {
    sorts++;
    return original.call(this, compare);
  };
  try {
    const channels = compileExpressionChannels([{ slot: 'prism', entries, paired }], slots, 1);
    assert.equal(Object.keys(channels).length, size * 4);
    const [first, second] = Object.values(channels);
    assert.notEqual(first!.targetNodeId, second!.targetNodeId);
    assert.deepEqual(
      first!.keys.map((k) => k.timeSeconds),
      differentRest ? [0, 1] : [0, 0.5, 0.75, 1],
    );
    assert.deepEqual(
      second!.keys.map((k) => k.timeSeconds),
      differentRest ? [0, 1] : stagger ? [0, 0.625, 1] : [0, 0.5, 0.75, 1],
    );
  } finally {
    Array.prototype.sort = original;
  }
  return sorts;
};
for (const size of [16, 32]) {
  assert.equal(timelineSorts(size, false, false), 1);
  assert.equal(timelineSorts(size, true, false), 2);
  assert.equal(timelineSorts(size, false, true), 2);
}

const budgetFixture = () => {
  const planes = Array.from({ length: 64 }, (_, i) => makePlanes('rig/' + i + '/prism')).flatMap(
    (pair, i) =>
      i === 0
        ? pair.map((plane, j) => ({
            ...plane,
            transform: { ...plane.transform, scale: pair[1 - j]!.transform.scale },
          }))
        : pair,
  );
  const matches = indexExpressionSlots(planes).get('prism')!;
  let targets = 0;
  const counted = matches.map((slot) => ({
    ...slot,
    nodes: slot.nodes.map((node) => ({
      ...node,
      get id() {
        targets++;
        return node.id;
      },
    })),
  }));
  const slots = { get: () => counted };
  // 254 changes plus both clip boundaries, except one panel already starts glowing.
  const entries = Array.from({ length: 254 }, (_, i) => ({
    startTime: (i + 1) / 256,
    endTime: null,
    variant: i % 2 ? 'clear' : 'glowing',
  }));
  const spec = {
    slot: 'prism',
    entries,
    paired: entries,
    path: 'rig.ashfox',
    span: sourceSpan('rig', 0, 1),
  };
  const second = { ...spec, span: sourceSpan('rig', 1, 2) };
  const clip = (id: string) => ({
    id,
    name: id,
    durationSeconds: 1,
    fps: 24,
    loop: 'once' as const,
    channels: {},
    triggers: {},
  });
  const plan = (used: number) => {
    const ledger = new InstantiationLedger(() => assert.fail());
    ledger.use('motionKeys', spec.path, spec.span, used);
    return planMotionExpressions(
      ledger.snapshot(),
      slots,
      { a: clip('a'), b: clip('b') },
      { a: [spec], b: [second] },
    );
  };
  return { plan, second, targets: () => targets };
};
const checkExpressionBudget = () => {
  const { plan, second, targets } = budgetFixture();
  const overflow = plan(5);
  assert.ok(!overflow.ok);
  assert.deepEqual(
    overflow.diagnostics.map((d) => [d.code, d.path, d.span]),
    [['asset.instantiation-limit', second.path, second.span]],
  );
  assert.equal(targets(), 0, 'no target IDs read for materialization, even in the first clip');
  const exact = plan(4);
  assert.ok(exact.ok);
  assert.equal(exact.plans.size, 2);
  for (const emit of exact.plans.values()) {
    const channels = Object.values(emit());
    assert.equal(channels.length, 128);
    assert.equal(
      channels.reduce((n, c) => n + c.keys.length, 0),
      32766,
    );
    assert.ok(channels.every((c) => c.keys.every((k) => k.interpolation === 'step')));
    assert.deepEqual(
      channels
        .slice(0, 4)
        .map((c) => [c.keys[0]!.value[0], c.keys[1]!.timeSeconds, c.keys.at(-1)!.timeSeconds]),
      [
        [0, 2 / 256, 1],
        [1, 2 / 256, 1],
        [1, 1 / 256, 1],
        [0, 1 / 256, 1],
      ],
    );
  }
  assert.equal(targets(), 256);
};
checkExpressionBudget();

// Motion time bounds, channel checks, curves/waves, and unbound joint frame-map diagnostics.
{
  const compile = (body: string) => compileWorkspace(root, { rig: sourceWith(body) });
  const pose = 'pose high { chest.rotation = (0deg, 0deg, 10deg); }';
  const later = '1s + 1s / 1000000000000000000';
  for (const time of ['0s', '1s', later]) {
    for (const body of [
      `${pose} at ${time} pose high smooth;`,
      `cue ${time} event "hit";`,
      `cue 0s..${time} event "hit";`,
      `expression eye { at ${time} = open; }`,
      `track root.rotation { key ${time} = (1deg,0deg,0deg) step; }`,
    ]) {
      const result = compile(body);
      assert.deepEqual(
        result.ok ? [] : result.diagnostics.map((d) => d.code),
        time === later ? ['asset.invalid-motion-key'] : [],
        body,
      );
    }
    const ik = compileCreature(
      `motion m : Rig {duration=1s; fps=20; loop=once; ik leg_l {foot_lock=0s..${time};}}`,
      ['m'],
    );
    assert.deepEqual(
      diagnosticCodes(ik),
      time === later ? ['asset.invalid-motion-key'] : [],
      JSON.stringify(ik.ok ? [] : ik.diagnostics),
    );
  }
  for (const range of ['1s..1s', '1s..0s']) {
    const result = compile(`expression eye {at ${range} = open;}`);
    assert.ok(!result.ok && result.diagnostics[0]?.code === 'asset.invalid-motion-key');
  }
  for (const range of ['1s..1s', '1s..1s - 1s / 1000000000000000000']) {
    const result = compile(`cue ${range} event "hit";`);
    assert.deepEqual(
      result.ok ? [] : result.diagnostics.map((d) => d.code),
      range === '1s..1s' ? [] : ['asset.invalid-motion-key'],
    );
  }
  for (const [body, channels, missing] of [
    ['secondary root : joint { stiffness = 1; }', 'position', 'rotation'],
    ['secondary spine : chain { stiffness = 1; }', 'position', 'rotation'],
    ['secondary spine : chain { stiffness = 1; }', 'rotation', ''],
    ['squash root { pivot = 1u; }', 'scale', 'position'],
    ['squash root { pivot = 0u; }', 'scale', ''],
    ['squash root { axis = x; pivot = 1u; }', 'scale', ''],
  ] as const) {
    const source = sourceWith(body)
      .replace('(rotation, scale)', channels)
      .replace('socket wing:', 'chain spine = [root, chest]; socket wing:');
    const result = compileWorkspace(root, { rig: source });
    assert.deepEqual(
      result.ok ? [] : result.diagnostics.map((d) => d.code),
      missing ? ['asset.motion-channel'] : [],
    );
    if (!result.ok) assert.ok(result.diagnostics[0]!.message.includes(missing));
  }
  const curveRes = compile(
    `${pose} at 0s pose high anticipate(0.25); wave chest.rotation.x = breath(0.75s, 0.5) * 3deg;`,
  );
  assert.ok(curveRes.ok);
  const { hir } = curveRes;
  const motion = Object.values(hir.motions)[0]!;
  assert.deepEqual(motion.poseKeys[0]!.curve, { kind: 'anticipate', params: [0.25] });
  assert.deepEqual(motion.waves[0]!.spec, { kind: 'breath', period: 0.75, inhale: 0.5 });
  assert.equal(motion.waves[0]!.scale, 3);
  for (const body of [
    `${pose} at 0s pose high anticipate(7u);`,
    'wave chest.rotation.x = breath(7u);',
  ]) {
    const source = sourceWith(body);
    const result = compile(body);
    assert.ok(!result.ok);
    assert.deepEqual(
      result.diagnostics.map((d) => source.slice(d.span.start.offset, d.span.end.offset)),
      ['7u'],
    );
  }
  assert.ok(instantiateAsset(hir).ok);
  const contract = Object.values(hir.rigs)[0]!;
  const joints = { ...contract.joints, unbound: { ...contract.joints.chest!, id: 'unbound' } };
  const rigs = { [contract.symbol.key]: { ...contract, joints } };
  for (const target of ['track', 'pose']) {
    const invalid = {
      ...motion,
      tracks:
        target === 'track'
          ? motion.tracks.map((t) => ({ ...t, target: 'unbound' }))
          : motion.tracks,
      poses:
        target === 'pose'
          ? motion.poses.map((p) => ({
              ...p,
              entries: p.entries.map((e) => ({ ...e, target: 'unbound' })),
            }))
          : motion.poses,
    };
    const result = instantiateAsset({ ...hir, rigs, motions: { [motion.symbol.key]: invalid } });
    assert.ok(!result.ok && !('ir' in result));
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      Array(target === 'pose' ? 1 : 2).fill('asset.motion-frame-map'),
    );
  }
}

// Optional scalar evaluation candidates and motion weight/decay diagnostics.
{
  const span = sourceSpan('2s', 0, 2);
  const state = { path: 'fern.ashfox' };
  const probe = (unit: 'unit' | 'ratio' | 'second', types: ScalarCandidates) => {
    const errors: Parameters<HirIssue>[] = [];
    let reads = 0;
    const value = evalOptionalScalar(
      { issue: (...args) => errors.push(args) },
      state,
      {
        kind: 'property',
        name: 'stride',
        span,
        get value(): ProgramExpr {
          reads++;
          return {
            kind: 'number',
            numerator: 2n,
            denominator: 1n,
            unit,
            rawUnit: unit,
            text: '2',
            span,
          };
        },
      },
      types,
    );
    return { value, errors, reads };
  };
  assert.equal(evalOptionalScalar({ issue: assert.fail }, state, undefined, ['unit']), undefined);
  const failed = probe('second', ['unit']);
  assert.equal(failed.reads, 1);
  assert.equal(failed.value, undefined);
  assert.equal(failed.errors.length, 1);
  assert.deepEqual(probe('second', ['unit', 'ratio']), { ...failed, reads: 2 });
  assert.deepEqual(probe('unit', ['unit', 'ratio']), { value: 2, errors: [], reads: 1 });
  assert.deepEqual(probe('ratio', ['unit', 'ratio']), { value: 2, errors: [], reads: 2 });
  const compile = (weight: string, decay: string) => {
    const source = sourceWith(`
    layer fern_flutter : additive { weight = ${weight}; track chest.rotation { key 0s = (0deg, 0deg, 0deg) step; } }
    recoil chest { at = 0.1s; impulse = (1deg, 0deg, 0deg); decay = ${decay}; }`);
    const result = compileWorkspace(root, { rig: source });
    return result.ok
      ? []
      : result.diagnostics.map(({ span: s }) => source.slice(s.start.offset, s.end.offset));
  };
  assert.deepEqual(compile('0', '0.2s'), []);
  assert.deepEqual(compile('2s', '0.2s'), ['2s']);
  assert.deepEqual(compile('1', '3deg'), ['3deg']);
  assert.deepEqual(compile('unknown_alpha + unknown_beta', '0.2s'), ['unknown_alpha']);
}
