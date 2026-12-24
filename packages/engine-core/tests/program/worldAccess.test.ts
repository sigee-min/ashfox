import assert from 'node:assert/strict';
import { resolveAccessBatch as solve, type AccessRequest } from '../../src/compiler/world/access';

type Span = [number, number, number, number, number, number?];
type Goal = { targetId: string; x: number; z: number; y: number };
type Want = [number, number, number, number, string] | [number, string];
type Opts = { g?: Span[]; w?: Span[]; v?: Span[]; b?: number[]; sup?: number; wide?: number };
const dirs = [1, 0, -1, 0, 1];
const key = (x: number, z: number, y?: number) => (y == null ? `${x},${z}` : `${x},${z},${y}`);
const flip = <T>(list: readonly T[] = []) => [...list].reverse();
const box = (...span: Span) => span;
const rect = ([minX, maxX, minZ, maxZ]: Span | number[]) => ({ minX, maxX, minZ, maxZ });
const inside = (r: Span, x: number, z: number) => r[0] <= x && x <= r[1] && r[2] <= z && z <= r[3];
const at = (list: Span[] | undefined, x: number, z: number) =>
  list?.find((r) => inside(r, x, z))?.[4] ?? null;
const hit = (list: Span[], x: number, z: number, low: number, high: number) =>
  list.some((r) => inside(r, x, z) && r[4] < high && low < (r[5] ?? 9));
const goal = (x: number, z: number, y = 0, targetId = 't'): Goal => ({ targetId, x, z, y });
const base = { localThreshold: { x: 0, y: 0, z: 0 }, headroomTicks: 4, swingDepth: 1 };
const port = (id: string, x = 0, z = 0, y = 0, rot = 0, width = 1): AccessRequest => ({
  placement: { origin: { x, y, z }, rotation: rot as 0 | 1 | 2 | 3 },
  port: { ...base, stoopDepth: 1, portId: id, sourceId: id, localOutward: { dx: 1, dz: 0 }, width },
});
const ok = (d: number, r: number, b: number, id = 't'): Want => [1, d, r, b, id];
const no = (reason: string): Want => [0, reason];
const run = (b: number[], opts: Opts, goals: Goal[], reqs: AccessRequest[], rev = false, m = 0) => {
  const sample = (x: number, z: number) => ({
    groundY: at(opts.g, x, z) ?? 0,
    waterY: at(opts.w, x, z),
  });
  const vols = (opts.v ?? []).map((r, i) => ({
    id: `${i}`,
    bounds: { ...rect(r), minY: r[4], maxY: r[5] ?? 9 },
  }));
  const limit = m ? { maxSearchMeters: m, blockMeters: 0.5 } : { maxSearchRadius: 8 };
  const world = { bounds: rect(b), sample };
  const cfg = { seed: 7, maxSupportTicks: opts.sup ?? 6, walkWidth: opts.wide ?? 1, ...limit };
  return rev
    ? solve(world, flip(goals), flip(vols), flip(reqs), cfg)
    : solve(world, goals, vols, reqs, cfg);
};
const check = (name: string, reqs: AccessRequest[], goals: Goal[], ws: Want[], opts: Opts = {}) => {
  const bounds = opts.b ?? [-5, 5, -5, 5];
  const out = run(bounds, opts, goals, reqs);
  assert.deepEqual(run(bounds, opts, goals, reqs, true), out, name);
  const byCol = new Map(out.reservedWalk.map((cell) => [key(cell.x, cell.z), cell]));
  const level = new Set(goals.map((cell) => key(cell.x, cell.z, cell.y)));
  out.results.forEach((res, i) => {
    const want = ws[i];
    if (!res.ok)
      return assert.ok(want[0] === 0 && res.reason === want[1] && res.blockers.length > 0, name);
    assert.deepEqual(
      [1, res.cost.distance, res.cost.risers, res.cost.bends, res.targetId],
      want,
      name,
    );
    [res.walk[0], ...res.stoop].forEach((cell) => level.add(key(cell.x, cell.z, cell.y)));
    const stoopY = new Map(res.stoop.map((cell) => [key(cell.x, cell.z), cell.y]));
    const walkY = new Map<string, number>();
    const end = res.walk[res.walk.length - 1];
    assert.ok(
      goals.some(
        (t) => t.targetId === res.targetId && t.x === end.x && t.z === end.z && t.y === end.y,
      ),
      name,
    );
    res.walk.forEach((step, j) => {
      const col = key(step.x, step.z);
      const cell = byCol.get(col)!;
      const prev = res.walk[j - 1];
      const groundY = at(opts.g, step.x, step.z) ?? 0;
      const waterY = at(opts.w, step.x, step.z);
      const last = j === res.walk.length - 1;
      assert.ok(!walkY.has(col) || walkY.get(col) === step.y, name);
      assert.ok(!stoopY.has(col) || stoopY.get(col) === step.y, name);
      walkY.set(col, step.y);
      if (prev)
        assert.ok(
          Math.abs(step.x - prev.x) + Math.abs(step.z - prev.z) === 1 &&
            Math.abs(step.y - prev.y) <= 1,
          name,
        );
      if (j > 0 && !last) assert.ok(Math.abs(step.y - groundY) <= (opts.sup ?? 6), name);
      if (j > 0 && waterY !== null)
        assert.ok(last ? step.y > waterY : groundY > waterY && step.y > waterY, name);
      if (j > 0 && step.y > groundY)
        assert.ok(!hit(opts.v ?? [], step.x, step.z, groundY, step.y), name);
      assert.ok(!hit(opts.v ?? [], step.x, step.z, step.y, step.y + step.headroomTicks), name);
      assert.deepEqual([step.y, step.kind, step.facing], [cell.y, cell.kind, cell.facing], name);
    });
  });
  for (const cell of out.reservedWalk) {
    const low = [0, 1, 2, 3].filter((d) => {
      const [nx, nz] = [cell.x + dirs[d], cell.z + dirs[d + 1]];
      const nb = byCol.get(key(nx, nz));
      return nb
        ? nb.y === cell.y - 1
        : goals.some((t) => t.x === nx && t.z === nz && t.y === cell.y - 1);
    });
    const stair = !(cell.y & 1) && !level.has(key(cell.x, cell.z, cell.y)) && low.length === 1;
    assert.equal(cell.kind, cell.y & 1 ? 'slab' : stair ? 'stair' : 'block', name);
    assert.deepEqual(
      cell.facing,
      stair ? { dx: -dirs[low[0]] || 0, dz: -dirs[low[0] + 1] || 0 } : null,
      name,
    );
  }
  return { out, byCol };
};
const one = port('p');
const hill = [box(2, 2, -2, 2, 1), box(3, 4, -2, 2, 2), box(5, 5, -2, 2, 1)];
const odd = [box(-2, 1, -2, 2, 3), box(2, 2, -2, 2, 2), box(3, 3, -2, 2, 1)];
const wall = [box(2, 2, -2, 2, 1), box(-2, -2, -2, 2, 1), box(-1, 1, -2, -2, 1)];
const rot = [port('a', 0, 0, 0, 1, 2), port('b', 0, 0, 0, 3)];
check('rot', rot, [goal(3, 0, 0, 'e'), goal(0, -3, 0, 'n')], [ok(2, 0, 0, 'n'), ok(4, 0, 2, 'e')]);
check('blk', [one], [goal(3, 0, 0, 'n'), goal(1, 3, 0, 'f')], [ok(3, 0, 1, 'f')], {
  v: [box(2, 2, -1, 1, 0, 4)],
});
check('tie', [one], [goal(2, 1, 0, 'z'), goal(2, -1, 0, 'a')], [ok(2, 0, 1, 'a')]);
const h = check('hill', [one], [goal(7, 0, 0, 'e')], [ok(6, 4, 0, 'e')], {
  g: hill,
  b: [-1, 8, -2, 2],
  sup: 0,
});
check('odd', [port('p', 0, 0, 3)], [goal(4, 0)], [ok(3, 3, 0)], { g: odd, sup: 0 });
check('wat', [one], [goal(4, 0)], [ok(7, 0, 3)], { w: [box(2, 2, -1, 1, 1)] });
check('hdr', [one], [goal(4, 0)], [ok(7, 0, 3)], { v: [box(2, 2, -1, 1, 3, 5)] });
check('swg', [one], [goal(3, 0)], [no('swing-blocked')], { v: [box(1, 1, 0, 0, 0, 4)] });
check('isl', [one], [goal(3, 0)], [no('unreachable')], { w: [...wall, box(-1, 1, 2, 2, 1)] });
check('tile', [port('p', -1, 0)], [goal(2, 0, 0, 'e')], [ok(2, 0, 0, 'e')]);
const shr = [port('a', 0, -1), port('b', 0, 1)];
const sharedOut = check('shr', shr, [goal(3, 0)], [ok(3, 0, 1), ok(3, 0, 1)]);
const sstD = [port('a', 2, -2, 2, 3), port('b', 4, 0, 1, 2)];
const sstG = [box(-2, 2, -3, 3, 2), box(3, 3, -3, 3, 1)];
const sst = check('sst', sstD, [goal(1, 0, 2)], [ok(2, 0, 1), ok(2, 1, 0)], { g: sstG });
const ordD = [port('a', 2, -2, 0, 3), port('b', 0, 0, 2)];
const gate = [box(0, 1, -1, -1, 0, 6), box(0, 1, 1, 1, 0, 6)];
check('ord', ordD, [goal(2, 1)], [ok(2, 2, 0), ok(2, 2, 1)], { v: gate });
const cflD = [port('a'), port('b', 2, 0, 2, 2)];
check('cfl', cflD, [goal(2, 0)], [ok(1, 0, 0), no('reservation-conflict')]);
check('stoop', [port('p', 0, 0, 0, 0, 2)], [goal(1, 2, 2)], [ok(3, 2, 2)]);
check('col', [port('p', 0, 0, 3)], [goal(2, 0, 0)], [ok(3, 3, 3)]);
const low = [-1, 0, 1].map((z) => goal(2, z, -8, 'low'));
const dip = { g: [box(2, 2, -1, 1, -8)] };
check('road', [one], [...low, goal(4, 0)], [ok(7, 0, 3)], dip);
const cut = { ...dip, b: [-5, 5, -1, 1] };
const shut = [no('unreachable'), no('street-blocked')];
const lost = check('cut', [one, port('q', 2, 0)], [...low, goal(5, 0)], shut, cut).out.results;
for (const res of lost) assert.ok(!res.ok && res.blockers.some((b) => b.sourceId === 'low'));
assert.ok(sharedOut.out.reservedWalk.some((cell) => cell.portIds.length > 1));
const shared = sst.byCol.get(key(2, 0))!;
assert.deepEqual(
  [shared.portIds, shared.kind, shared.facing],
  [['a', 'b'], 'stair', { dx: -1, dz: 0 }],
);
const fwd = h.out.results[0];
const back = run([-1, 8, -2, 2], { g: hill, sup: 0 }, [goal(0, 0, 0, 'w')], [port('p', 7, 0, 0, 2)])
  .results[0];
assert.ok(fwd.ok && back.ok);
const sig = (walk: typeof fwd.walk) => walk.map((step) => [step.x, step.z, step.y, step.kind]);
assert.deepEqual(sig(flip(back.walk)), sig(fwd.walk));
assert.equal(run([-10, 10, -2, 2], {}, [goal(5, 0)], [one], false, 4).results[0].ok, true);
assert.equal(run([-10, 10, -2, 2], {}, [goal(5, 0)], [one], false, 1.5).results[0].ok, false);
// Two cells wide from a one-block door, level across every row, down a slope.
const slope = [box(3, 4, -3, 3, -1), box(5, 8, -3, 3, -2)];
const kerb = [-1, 0, 1].map((z) => goal(6, z, -2));
const two = run([-5, 8, -3, 3], { g: slope, wide: 2 }, kerb, [one]);
assert.ok(two.results[0].ok);
for (let x = 1; x <= 6; x += 1) {
  const row = two.reservedWalk.filter((cell) => cell.x === x);
  assert.deepEqual([row.length, row[1].z - row[0].z, row[1].y - row[0].y], [2, 1, 0], `row ${x}`);
}
