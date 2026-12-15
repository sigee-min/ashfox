import assert from 'node:assert/strict';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import type { AssemblyContext, AssemblyState } from '../../src/compiler/program/asset/assembly';
import { buildRigContract } from '../../src/compiler/program/asset/definition';
import { buildMotion } from '../../src/compiler/program/asset/motion';

const path = 'combat.ashfox';
const parse = (body: string) =>
  parseAssetSource(
    `ashfox 1
module combat {
  resource Rig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
  }
  motion attack : Rig { duration = 1s; fps = 20; loop = once; ${body} }
}`,
    path,
  );

const compile = (body: string) => {
  const parsed = parse(body);
  assert.deepEqual(parsed.diagnostics, [], body);
  assert.ok(parsed.unit);
  const [rig, motion] = parsed.unit.declarations;
  assert.ok(rig?.kind === 'rig-contract');
  assert.ok(motion?.kind === 'motion');
  const rigEntry = {
    path,
    declaration: rig,
    symbol: { modulePath: path, name: 'Rig', kind: rig.kind, key: 'Rig' },
  } as const;
  const codes: string[] = [];
  const context: AssemblyContext = {
    resolve: () => rigEntry,
    chargeTree: () => {},
    issue: (file, span, code) => {
      assert.equal(file, path);
      assert.ok(span);
      codes.push(code);
    },
  };
  const state: AssemblyState = { path, imports: new Map(), symbols: new Map(), exports: new Map() };
  const Rig = buildRigContract(context, state, rigEntry, {});
  assert.ok(Rig);
  assert.equal(codes.length, 0);
  const result = buildMotion(
    context,
    state,
    {
      path,
      declaration: motion,
      symbol: { modulePath: path, name: 'attack', kind: motion.kind, key: 'attack' },
    },
    { Rig },
  );
  assert.ok(result?.combat);
  return { codes, combat: result.combat };
};

const valid = compile(`
  hitstop { at = 1s; } hitstop root {}
  recoil root(at = 0.2s); recoil { joint = root; }
  squash root { at = 0.7s; } squash root {}
  smear root { range = 0.3s..1s; } smear root {} smear root(at = 0s..0s);
`);
assert.deepEqual(valid.codes, []);
assert.deepEqual(
  valid.combat.hitstops?.map((op) => [op.jointId, op.at]),
  [
    [undefined, 1],
    ['root', 0],
  ],
);
assert.deepEqual(
  valid.combat.recoils?.map((op) => [op.jointId, op.at]),
  [
    ['root', 0.2],
    ['root', 0],
  ],
);
assert.deepEqual(
  valid.combat.squashes?.map((op) => op.at),
  [0.7, 0],
);
assert.deepEqual(
  valid.combat.smears?.map((op) => [op.start, op.end]),
  [
    [0.3, 1],
    [0, 0.05],
    [0, 0],
  ],
);

const reject = (body: string, code: string) => {
  const result = compile(body);
  assert.ok(result.codes.includes(code), `${body} -> ${result.codes}`);
  assert.deepEqual(result.combat, {}, body);
};
for (const kind of ['recoil', 'smear', 'squash']) reject(`${kind} {}`, 'asset.motion-target');
for (const kind of ['hitstop', 'recoil', 'smear', 'squash']) {
  reject(`${kind} missing {}`, 'asset.motion-target');
  reject(`${kind} root { range = 0.5s; }`, 'asset.invalid-motion-key');
}
for (const kind of ['hitstop', 'recoil', 'squash']) {
  for (const at of ['0s..1s', '-0.1s', '1.01s']) {
    reject(`${kind} root { at = ${at}; }`, 'asset.invalid-motion-key');
  }
}
for (const at of ['0.3s', '0.8s..0.2s', '-0.1s..0s', '0s..1.1s']) {
  reject(`smear root { at = ${at}; }`, 'asset.invalid-motion-key');
}
const overflow = '9'.repeat(320) + 's';
reject(`hitstop { at = ${overflow}; }`, 'asset.value.rational-limit');
reject(`smear root { range = 0s..${overflow}; }`, 'asset.value.rational-limit');
reject('hitstop { joint = 1; }', 'asset.motion-target');
for (const body of [
  'recoil root { at = 0s; at = 1s; }',
  'smear root(at = 0s..1s, range = 0s..0.5s);',
  'smear root { at = 0s; range = 0s..1s; }',
  'hitstop root { joint = root; }',
])
  assert.ok(
    parse(body).diagnostics.some((d) => d.code === 'asset.invalid-property'),
    body,
  );

const mixed = compile('hitstop {} recoil root { at = 1u; } squash root {}');
assert.ok(mixed.codes.length);
assert.equal(mixed.combat.hitstops?.length, 1);
assert.equal(mixed.combat.squashes?.length, 1);
assert.equal(mixed.combat.recoils, undefined);

const tick = '1s / 100000000000000000';
reject(`hitstop { at = 1s + ${tick}; }`, 'asset.invalid-motion-key');
reject(`smear root { range = 1s..(1s - ${tick}); }`, 'asset.invalid-motion-key');
