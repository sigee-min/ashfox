import assert from 'node:assert/strict';
import { buildAssetHir } from '../../src/compiler/program/asset/hir';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { resolveWorkspaceEntryCompilation } from '../../src/project/workspace/graph';
import { workspaceFixture } from '../project/workspace/fixtures';
import { creatureSource } from './authorfixture';

const path = 'creature/main.ashfox';
const waveSource = (call: string, target = 'torso.rotation.x') =>
  creatureSource(
    `motion m for Rig { duration = 1s; fps = 20; loop = once; wave ${target} = ${call}; }`,
    ['m'],
  );

for (const rhs of ['0deg', '1deg + 2deg', '(2deg)', 'breath', 'unknown(1s)', '']) {
  const source = waveSource(rhs);
  const parsed = parseAssetSource(source, path);
  const start = source.indexOf(`${rhs};`, source.indexOf('wave torso.rotation.x'));
  assert.equal(parsed.unit, null, rhs);
  assert.deepEqual(
    parsed.diagnostics.map((d) => [d.path, d.code, d.span.start.offset, d.span.end.offset]),
    [[path, 'asset.invalid-property', start, start + (rhs.length || 1)]],
    rhs,
  );
}

const compileWave = (call: string, target?: string) => {
  const source = waveSource(call, target);
  const workspace = workspaceFixture([{ path, source }], {
    root: 'creature',
    packageName: 'creature',
    entries: [{ name: 'creature', path: 'main.ashfox' }],
  });
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'creature',
    entryName: 'creature',
  });
  assert.ok(resolved.ok);
  return { source, result: buildAssetHir(resolved.value.closure) };
};

for (const [call, offending, code] of [
  ['breath(perod = 1s)', 'perod = 1s', 'asset.invalid-property'],
  ['breath(period = 1s, period = 2s)', 'period = 2s', 'asset.duplicate-property'],
  ['breath(1s, period = 2s)', 'period = 2s', 'asset.duplicate-property'],
  ['breath(period = 1s, 2s)', '2s', 'asset.duplicate-property'],
  ['breath(1s, 0.4, 0.7)', '0.7', 'asset.invalid-property'],
  ['flap(inhale = 0.3)', 'inhale = 0.3', 'asset.invalid-property'],
  ['simplex(2, 3deg, 4, 1s, 8)', '8', 'asset.invalid-property'],
] as const) {
  const { source, result } = compileWave(call);
  assert.equal(result.ok, false, call);
  const start = source.indexOf(call) + call.lastIndexOf(offending);
  assert.deepEqual(
    result.diagnostics.map((d) => [d.path, d.code, d.span.start.offset, d.span.end.offset]),
    [[path, code, start, start + offending.length]],
    call,
  );
}

const binding = (call: string, target?: string) => {
  const { result } = compileWave(call, target);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  return Object.values(result.hir.motions)[0]!.waves[0]!;
};

const spec = (call: string, target?: string) => binding(call, target).spec;
const scaled = binding('breath(0.8s, inhale = 0.5) * 3deg');
assert.deepEqual(scaled.spec, { kind: 'breath', period: 0.8, inhale: 0.5 });
assert.equal(scaled.scale, 3);

assert.deepEqual(spec('breath()'), { kind: 'breath', period: 2.5, inhale: 0.42 });
assert.deepEqual(spec('flap()'), { kind: 'flap', period: 0.42, downRatio: 0.38 });
assert.deepEqual(spec('simplex()'), { kind: 'simplex', freq: 1.5, amp: 1, seed: 1, period: 1 });
assert.deepEqual(spec('breath(inhale = 0.3, 2s)'), { kind: 'breath', period: 2, inhale: 0.3 });
assert.deepEqual(spec('flap(1s, 0.25, com_lift = 2u)'), {
  kind: 'flap',
  period: 1,
  downRatio: 0.25,
  comLiftAmp: 2,
});
assert.deepEqual(spec('simplex(2, 3deg, 4, 5s)'), {
  kind: 'simplex',
  freq: 2,
  amp: 3,
  seed: 4,
  period: 5,
});
assert.deepEqual(spec('simplex(amp = 2u)', 'pelvis.position.y'), {
  kind: 'simplex',
  freq: 1.5,
  amp: 2,
  seed: 1,
  period: 1,
});
