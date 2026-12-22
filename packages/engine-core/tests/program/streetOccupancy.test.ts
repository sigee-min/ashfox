import assert from 'node:assert/strict';
import * as SO from '../../src/compiler/world/streetOccupancy';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { registerTest } from '../support/pending';
import { compileDirectoryDiskCached, loadSlicedShowcaseWorkspace } from '../support/showcasecache';

type Pt = [string, number, number, 'explicit' | 'generated', number?];
const mk = (id: string, x: number, z: number, e: Partial<SO.PoleCandidate> = {}) => ({
  id,
  x,
  z,
  asset: 'village_lantern',
  poleClass: 'emitter' as const,
  origin: 'generated' as const,
  zoneKind: 'route' as const,
  routeDistanceM: 0,
  ...e,
});
const ex = (id: string, x: number, z: number, line?: number, minSpacingM?: number) => {
  const s = line ? { line, column: 1, offset: 0 } : undefined;
  const source = s ? { file: 'w', label: id, span: { start: s, end: s } } : undefined;
  return mk(id, x, z, { origin: 'explicit', zoneKind: 'explicit', minSpacingM, source });
};
const verify = (pts: readonly Pt[]) =>
  pts.reduce((near, [ai, ax, az, ao, am], i) => {
    for (const [bi, bx, bz, bo, bm] of pts.slice(i + 1)) {
      const req = Math.max(ao === 'explicit' && bo === 'explicit' ? 7 : 10, am ?? 0, bm ?? 0);
      assert.ok(Math.hypot(ax - bx, az - bz) >= req - 1e-9, `${ai}/${bi}`);
      near = Math.min(near, Math.hypot(ax - bx, az - bz));
    }
    return near;
  }, Infinity);
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  const o = new SO.StreetOccupancy();
  const r = o.reserveExplicitBatch([
    ex('a', 0, 0, 3),
    ex('b', 6.999, 0, 4),
    ex('c', 7, 0),
    ex('d', -10, 0, 0, 14),
  ]);
  assert.ok(r.length === 2 && /w:3:1.*w:4:1|w:4:1.*w:3:1/.test(SO.formatPoleConflict(r[0]!)));
  assert.ok(o.reserve(mk('g0', 16.999, 0)) && !o.reserve(mk('g1', 17, 0)));
  assert.equal(o.reserve(mk('s', 3, 0, { asset: 'traffic_signal', poleClass: 'signal' })), null);
  assert.deepEqual(
    [
      SO.poleClassOf({ w: { kind: 'y', half: [0.2, 0.2] } }, 'w'),
      SO.poleClassOf({ c: { kind: 'l', pole: 'emitter', half: [1, 0.3] } }, 'c'),
      SO.nominalRoutePitchM('avenue'),
    ],
    [undefined, 'emitter', 16],
  );
  const jz = { zoneId: 'j1', zoneCenter: [-20, -20] as const, zoneRadiusM: 4 };
  const cs = [
    mk('r', -20, -20),
    mk('ja', -20, -20, { ...jz, zoneKind: 'junction', routeDistanceM: 1 }),
    mk('jb', -19, -20, { ...jz, zoneKind: 'landing' }),
    mk('blk', 40, 0, { slotId: 's' }),
    mk('fb', 42, 0, { slotId: 's', routeDistanceM: 1 }),
  ];
  const arb = (l: SO.PoleCandidate[], block = 'blk') =>
    new SO.StreetOccupancy().arbitrate(l, (c) => c.id !== block).accepted.map((c) => c.id);
  assert.deepEqual(
    [arb(cs), arb([...cs].reverse())],
    [
      ['jb', 'fb'],
      ['jb', 'fb'],
    ],
  );
  const jSpec = {
    zoneKind: 'junction' as const,
    zoneId: 'j',
    zoneCenter: [0, 0] as const,
    zoneRadiusM: 6,
  };
  const jPair = [
    mk('j', -5, 0, jSpec),
    mk('rin', 5, 0),
    mk('rb', 6, 0),
    mk('rout', 6.001, 0),
    mk('rok', -15, 0),
    mk('sig', 0, 0, { asset: 'traffic_signal', poleClass: 'signal' }),
  ];
  const exp = ['j', 'rok', 'rout', 'sig'];
  assert.deepEqual([arb(jPair), arb([...jPair].reverse())], [exp, exp]);
  assert.deepEqual(arb([jPair[0]!, jPair[1]!], 'j'), ['rin']);
  const sep = (first: SO.PoleCandidate, second: SO.PoleCandidate, reserve = false) => {
    const idx = new SO.StreetOccupancy();
    if (reserve) assert.equal(idx.reserve(first), null);
    else assert.equal(idx.arbitrate([first]).accepted[0]?.id, first.id);
    return idx.arbitrate([second]).rejected[0]?.reason;
  };
  assert.deepEqual(
    [
      sep(jPair[0]!, jPair[1]!),
      sep(jPair[1]!, jPair[0]!),
      sep(
        mk('ex', -5, 0, { origin: 'explicit', zoneKind: 'explicit' }),
        mk('jc', 5, 0, jSpec),
        true,
      ),
      sep(
        mk('exz', -5, 0, { ...jSpec, origin: 'explicit', zoneKind: 'explicit' }),
        jPair[1]!,
        true,
      ),
    ],
    ['zone_occupied', 'zone_occupied', 'zone_occupied', 'zone_occupied'],
  );
  for (const n of [1000, 10000]) {
    const idx = new SO.StreetOccupancy();
    const res = idx.arbitrate(
      Array.from({ length: n }, (_, i) => {
        const j =
          i % 4 === 0
            ? {
                zoneKind: 'junction' as const,
                zoneId: `j${i}`,
                zoneCenter: [i * 6 + 1, 0] as const,
                zoneRadiusM: 6,
              }
            : {};
        return mk(`p${i}`, i * 6, j.zoneId ? 0 : (i & 3) * 2, { ...j, routeDistanceM: i });
      }),
    );
    assert.ok(
      res.accepted.length >= n / 4 &&
        verify(idx.occupants().map((p): Pt => [p.id, p.x, p.z, p.origin])) >= 10 &&
        res.stats.comparisons < n * 16 &&
        res.stats.rejections.zone_occupied === n / 4,
    );
  }
  const { cfg, files } = loadSlicedShowcaseWorkspace({ worlds: ['fantasy_harbor'] });
  const e = compileDirectoryDiskCached(cfg, files).products.find((p) => p.kind === 'world')!;
  if (e.kind !== 'world') throw new Error('expected world');
  const { world: w } = e;
  const take = (l: readonly { asset: string; position: readonly number[] }[], o: Pt[3]): Pt[] =>
    l
      .filter((p) => SO.poleClassOf(w.fixtures, p.asset) === 'emitter')
      .map((p) => [p.asset, p.position[0]!, p.position[2]!, o]);
  const hp = [
    ...take(w.pois, 'explicit'),
    ...take(
      w.settlements.flatMap((s) => s.village?.props ?? []),
      'generated',
    ),
    ...take(w.scatters, 'generated'),
  ];
  assert.equal(hp.filter((p) => p[3] === 'explicit').length, 10);
  verify(hp);
};
registerTest(run());
