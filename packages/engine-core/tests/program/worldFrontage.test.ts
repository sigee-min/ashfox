import assert from 'node:assert/strict';
import * as F from '../../src/compiler/world/frontage';

type Ok = Extract<F.FrontageResult, { ok: true }>;
type In = Omit<F.FrontageInput, 'grid'>;
/** A centred square grid; `fn` gives [usable, height, water] per cell. */
const g = (fn: (x: number, z: number) => number[] = () => [1, 0, 0], n = 48): F.UsableGrid => {
  const half = n / 2;
  const at = Array.from({ length: n * n }, (_, i) => fn((i % n) - half, Math.floor(i / n) - half));
  const usable = Uint8Array.from(at, (v) => v[0]!);
  const heightTicks = Int32Array.from(at, (v) => v[1]!);
  const water = Uint8Array.from(at, (v) => v[2] ?? 0);
  const box = { minX: -n / 2, minZ: -n / 2, sizeX: n, sizeZ: n };
  return { ...box, usable, water, heightTicks, waterLevelTicks: heightTicks };
};
/** What holds for every solved world: reachability, names, widths, gaps, joins and lots. */
const sound = (r: Ok, input: In, { water, minX, minZ, sizeX }: F.UsableGrid) => {
  const at = new Map(r.publicCells.map((c) => [`${c.x},${c.z}`, c]));
  for (const c of r.publicCells) {
    const wet = water[(c.z - minZ) * sizeX + c.x - minX];
    assert.ok(!wet || c.surface === 'bridge', `${c.surface} on water at ${c.x},${c.z}`);
  }
  const reached = new Set([r.publicCells[0]!]);
  for (const c of reached)
    for (const d of [-1, 1])
      for (const n of [at.get(`${c.x + d},${c.z}`), at.get(`${c.x},${c.z + d}`)])
        if (n && Math.abs(n.y - c.y) <= 1) reached.add(n);
  assert.equal(reached.size, r.publicCells.length, 'reachability');
  const edged = input.paths.every((p) => r.edges.some((e) => e.pathId === p.id));
  const paved = r.publicCells.filter((c) => c.surface === 'plaza').flatMap((c) => c.routeIds);
  const placed = (input.plazas ?? []).every((p) => paved.includes(p.id));
  assert.ok(edged && placed, 'every path is an edge and every plaza is paved');
  // Straight stretches longer than the street is wide; `t` runs along, `lat` stays.
  const runs = r.edges.flatMap((e) => {
    const x = (i: number) => e.centerline[i]!.x !== e.centerline[i - 1]!.x;
    const last = e.centerline.length - 1;
    const turns = [...Array(last).keys()].filter((i) => i > 0 && x(i) !== x(i + 1));
    return [...turns, last].flatMap((to, k, ends) => {
      const cells = e.centerline.slice(ends[k - 1] ?? 0, to + 1);
      const along = x(to);
      const lat = along ? cells[0]!.z : cells[0]!.x;
      const t = cells.map((c) => (along ? c.x : c.z));
      const cell = (u: number, k = 0) => at.get(along ? `${u},${lat + k}` : `${lat + k},${u}`);
      const open = (u: number) => /street|bridge/.test(cell(u)?.surface ?? '');
      const run = { e, along, lat, t, cell, open, ...F.crossOffsets(e.width) };
      return cells.length > e.width ? [run] : [];
    });
  });
  for (const [i, a] of runs.entries()) {
    for (const t of a.t.slice(a.e.width, -a.e.width).filter(a.open)) {
      const strip = Array.from({ length: a.e.width + 2 }, (_, k) => a.cell(t, a.lo - 1 + k));
      if (strip.some((s) => s?.surface === 'junction' || s?.surface === 'plaza')) continue;
      const wide = strip.filter((s) => s?.routeIds.includes(a.e.pathId));
      assert.equal(wide.length, a.e.width, `width ${a.e.pathId}`);
    }
    for (const b of runs.slice(0, i)) {
      const gap = Math.max(b.lat + b.lo - a.lat - a.hi, a.lat + a.lo - b.lat - b.hi) - 1;
      if (a.along !== b.along || gap >= F.STREET_GAP) continue;
      const beside = a.t.filter((t) => b.t.includes(t) && a.open(t) && b.open(t));
      assert.ok(beside.length < 2, `side by side ${a.e.pathId} ${b.e.pathId}`);
    }
  }
  for (const a of r.edges)
    for (const b of r.edges.filter((e) => e !== a)) {
      let run = 0;
      for (const c of a.centerline) {
        const on = at.get(`${c.x},${c.z}`)!;
        run = on.surface !== 'plaza' && on.routeIds.includes(b.pathId) ? run + 1 : 0;
        assert.ok(run <= Math.max(a.width, b.width), `shared ${a.pathId} ${b.pathId}`);
      }
    }
  assert.equal(r.lots.length, input.placements?.[0]?.count ?? 0, 'lot count');
  const streets = r.publicCells.map((c) => ({ minX: c.x, maxX: c.x, minZ: c.z, maxZ: c.z }));
  for (const [i, { bounds: b }] of r.lots.entries()) {
    const taken = [...r.lots.slice(0, i).map((o) => o.bounds), ...streets];
    const hits = (o: F.Bounds2) =>
      b.minX <= o.maxX && b.maxX >= o.minX && b.minZ <= o.maxZ && b.maxZ >= o.minZ;
    assert.ok(!taken.some(hits), 'lot overlaps a lot or a street');
  }
};

const path = (id: string, rank: F.PathRank, from?: string, to?: string) => ({ id, rank, from, to });
const of = (scale: F.ZoneScale, rest: Partial<In> & Pick<In, 'paths'>, density = 0.5): In => {
  return { seed: 7, tileBlocks: 64, zone: { id: 'z', scale, density }, ...rest };
};
const sq = (id = 'h', x = 0, n = 7) => ({ id, size: [n, n] as const, center: { x, z: 0 } });
const lots = (count: number, front?: string, sizeX = 4, sizeZ = 3) => {
  const footprint = { sizeX, sizeZ, entryNormal: { dx: 0, dz: 1 } as const, approachDepth: 1 };
  return [{ sourceId: 'u', count, front, footprint }];
};
const main = path('m', 'central');
const lane = [path('s', 'access')];
const branches = [main, path('b1', 'local'), path('b2', 'local')];
const branch = [main, path('b', 'local')];
const town = { paths: [main], plazas: [sq()] };
const ends = { paths: [main], plazas: [sq('pW', -12, 5), sq('pE', 12, 5)] };
const way = { ...ends, paths: [main, path('l', 'local', 'pW', 'pE')] };
const g0 = g();
const wide = g(undefined, 96);
const vast = g(undefined, 128);
const slope = g((x, z) => [1, ((x + 24) >> 1) + ((z + 24) >> 2)]);
const pond = g((x, z) => (x * x + z * z <= 16 ? [0, 0, 2] : [1, 0]));
const river = g((x) => (x >= 2 && x <= 5 ? [0, 0, 1] : [1, 0]));
const ford = g((x, z) => (x >= 2 && x <= 5 && Math.abs(z) <= 2 ? [0, 0, 1] : [1, 0]));
const bed = g((x) => (x >= 2 && x <= 5 ? [0, 4, 1] : [1, 10]));
const deep = { ...bed, waterLevelTicks: bed.heightTicks.map(() => 10) };
const bay = g((x, z) =>
  Math.abs(z) <= 12 && x <= 5 && x >= (Math.abs(z) > 8 ? -10 : 2) ? [0, 0, 1] : [1, 0],
);
const split = g((x, z) => [Math.abs(z) <= 4 && (x <= 4 || x >= 12) ? 1 : 0, 0]);
const strip = g((_, z) => [Math.abs(z) <= 3 ? 1 : 0, 0]);
const reach = (r: Ok, id: string) =>
  Math.max(...r.edges.find((e) => e.pathId === id)!.centerline.map((c) => Math.abs(c.z)));
const widthIs = (w: number) => (r: Ok) =>
  r.edges[0]!.width === w && r.shoulders.length > 0 === w > 2;
const lotsOf = (least: number) => (r: Ok) =>
  r.lots.every(({ bounds: b }) => (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1) >= least);
const houses = (r: Ok) => r.lots as readonly F.StreetLot[];
const door = (l: F.StreetLot) => `${l.entryCell.x},${l.entryCell.z}`;
/** Pads are level, and a request moves off the entry cells it bars. */
const level = (r: Ok, input: In) => {
  const barred = houses(r).map((l) => l.entryCell);
  const placements = input.placements!.map((p) => ({ ...p, barred }));
  const next = F.solveFrontage({ ...input, grid: slope, placements });
  const moved = next.ok && !houses(next).some((l) => houses(r).map(door).includes(door(l)));
  return moved && houses(r).every((l) => l.padTick === l.entryCell.y);
};
const nearSquare = (r: Ok) =>
  new Set(houses(r).map((l) => l.entryNormal.dz)).size > 1 &&
  houses(r).every((l) => Math.hypot(l.entryCell.x, l.entryCell.z) < 20);
const depth = (b: F.Bounds2) => [-b.minZ, b.maxZ];
const nearLanes = (r: Ok) =>
  ['b1', 'b2'].every((id) => {
    const x = r.edges.find((e) => e.pathId === id)!.centerline[0]!.x;
    return Math.abs(x) < 12 && houses(r).some((l) => l.frontPathId === id);
  });
const behindLast = (r: Ok) =>
  reach(r, 'b') <= Math.max(...r.lots.flatMap((l) => depth(l.bounds))) + F.BRANCH_TAIL;
const stub = (r: Ok) => reach(r, 'b') === 3 + F.BRANCH_STUB;
const joined = (r: Ok, input: In) => {
  assert.deepEqual(F.solveFrontage({ ...input, grid: g0, paths: [...input.paths].reverse() }), r);
  const marks = r.edges.flatMap((e) => e.fixtures);
  assert.ok(marks.length > 0 && marks.every((f) => f.networkDistance % 6 === 0), 'fixtures');
  return r.publicCells.some((c) => c.surface === 'crossing');
};
const bridged = (r: Ok) => r.publicCells.some((c) => c.surface === 'bridge');
const westOnly = (r: Ok) => r.publicCells.every((c) => c.x <= 4);
const offPond = (r: Ok) => r.publicCells.every((c) => Math.hypot(c.x, c.z) > 4);
const overflow = of('medium', { paths: branches, plazas: [sq('h', 0, 9)] }, 0.6);
const full = { ...overflow, placements: lots(20, undefined, 3, 3) };
const bank = g((_, z) => (z > 3 ? [0, 0, 1] : [z >= -4 ? 1 : 0, 0]));
const ditch = g((_, z) => (z === 2 ? [0, 0, 1] : [z >= -4 && z <= 9 ? 1 : 0, 0]));
const dots = g((x, z) => [z >= -4 ? 1 : 0, 0, z > 3 && (x + z) % 2 ? 1 : 0]);
const far = g((_, z) => (z > 9 ? [0, 0, 1] : [z >= -9 ? 1 : 0, 0]));
const on = (support: F.LotRequest['support'], ask: In['placements'] = lots(3, undefined, 4, 5)) =>
  of('small', { paths: lane, placements: ask.map((p) => ({ ...p, support })) });
const banked = (r: Ok) =>
  new Set(houses(r).map((l) => l.entryCell.x < 0)).size === 2 &&
  houses(r).every(({ bounds: b, footprintBounds: f, entryCell: e, padTick }) => {
    const size = (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1);
    return e.z <= 3 && f.maxZ >= 4 && padTick === 1 && size === 24; // footprint and walk, no yard
  });
const wet = (l: F.LotBoundary) => l.support === 'water' && !l.padTick && l.footprintBounds.minZ > 3;
const box = ({ minX, maxX, minZ, maxZ }: F.Bounds2) => `${minX},${maxX},${minZ},${maxZ}`;
const floating = (r: Ok) => r.lots.every((l) => wet(l) && box(l.bounds) === box(l.footprintBounds));
const above = (r: Ok) =>
  bridged(r) && r.publicCells.every((c) => c.y >= (c.surface === 'bridge' ? 11 : 10));
const land = (i: In) => F.solveFrontage({ ...on('land', i.placements), grid: g0 });
const dry = (r: Ok, input: In) => JSON.stringify(land(input)) === JSON.stringify(r);
/** Water at tick 0 over a bed at the height given per cell. */
const pool = (fn: (x: number, z: number) => number[]) => {
  const p = g(fn);
  return { ...p, waterLevelTicks: p.heightTicks.map(() => 0) };
};
const shelf = pool((_, z) => (z > 3 ? [0, z > 8 ? -4 : -1, 1] : [z >= -4 ? 1 : 0, 0]));
const channel = (y: number) =>
  pool((_, z) => (z > 3 && z < 7 ? [0, -4, 1] : [Math.abs(z) <= 4 ? 1 : 0, z > 6 ? y : 0]));
const hull = (support: 'shore' | 'water', deep: number, part: Partial<F.Waterline>) => {
  const waterline = { minX: 0, minZ: 0, sizeX: 3, sizeZ: deep, draftTicks: 4, ...part };
  const ask = lots(3, undefined, 3, deep);
  return on(support, [{ ...ask[0]!, footprint: { ...ask[0]!.footprint, waterline } }]);
};
/** Two squares that want the middle: `a` may move, `b` may not. */
const rivals = (tolerance: number) => {
  const a = { ...sq('a', 0, 5), tolerance };
  return of('small', { paths: [], plazas: [a, { ...sq('b', 0, 5), links: ['a'] }] });
};
const shifted = (said: string) => (r: Ok) =>
  r.movedPlazas?.map((m) => `${m.id} ${m.dx} ${m.dz}`).join() === said;
const north = g((_, z) => [z >= -2 ? 1 : 0, 0]);
const moat = g((x, z) => [[5, 6, 7].includes(Math.max(Math.abs(x), Math.abs(z))) ? 0 : 1, 0]);
const terrace = g((x, z) => [Math.abs(z) <= 2 ? 1 : 0, x < -2 ? 4 : 0]);
const alone = of('small', { paths: [], plazas: [{ ...sq('a', 0, 5), tolerance: 16 }] });
const lane2 = { ...ends, paths: [main, path('l', 'access', 'pW', 'pE')] };
const hills = { paths: [main], plazas: [sq('pW', -8), sq('pE', 3)] };
const cliff = g((x) => [1, x >= 0 ? 12 : 0]);
const ramp = g((_, z) => [1, Math.abs(z) * 3]);
const trench = g((_, z) => [1, z >= -2 && z <= 1 ? 0 : 16]);
const one = of('small', { paths: lane, placements: lots(1) });
type Case = [string, F.UsableGrid, In, RegExp | ((r: Ok, input: In) => boolean)];
const cases: Case[] = [
  ['access lane', g0, of('small', { paths: lane }), widthIs(2)],
  ['local street', g0, of('small', { paths: [path('s', 'local')] }), widthIs(3)],
  ['large central', g0, of('large', town), widthIs(5)],
  ['small: no central', g0, of('small', town), /^central_forbidden_in_small m/],
  ['central, no square', g0, of('medium', { paths: [main] }), /^central_requires_plaza m/],
  ['level pads', slope, of('small', { paths: lane, placements: lots(4) }), level],
  ...[0.35, 0.6, 1].map((density, i): Case => {
    const two = of('small', { paths: lane, placements: lots(2, 's', 5, 7) }, density);
    return [`lot area at density ${density}`, g0, two, lotsOf([100, 59, 35][i]!)];
  }),
  ['overflow to streets', g0, full, (r) => new Set(houses(r).map((l) => l.frontPathId)).size > 1],
  ['square first', wide, of('medium', { ...town, placements: lots(6) }), nearSquare],
  ['crossings', g0, of('medium', { ...town, paths: branches, fixtureSpacing: 6 }), joined],
  ['near lanes', vast, of('medium', { ...town, paths: branches, placements: lots(2) }), nearLanes],
  ['trimmed', wide, of('medium', { ...town, paths: branch, placements: lots(2, 'b') }), behindLast],
  ['empty branch', wide, of('medium', { ...town, paths: branch }), stub],
  ['no parallel way', g0, of('medium', way), (r) => reach(r, 'l') >= 9],
  ['no room', strip, of('medium', { ...town, paths: branch }), /^no_room_for_branch b/],
  ['bridge', river, of('medium', ends), bridged],
  ['deck above deep water', deep, of('medium', ends), above],
  ['dry way', ford, of('medium', ends), (r) => !bridged(r)],
  ['dry way round a bay', bay, of('small', { paths: lane }), (r) => !bridged(r)],
  ['pond', pond, of('medium', { paths: [main], plazas: [{ id: 'h', size: [7, 7] }] }), offPond],
  ['square on water', pond, of('medium', town), /^plaza_unfit h/],
  ['largest land', split, of('small', { paths: lane }), westOnly],
  ['bad front', g0, of('small', { paths: lane, placements: lots(1, 'no') }), /_front_path no/],
  [
    'no space',
    g0,
    of('small', { paths: lane, placements: lots(99, 's') }),
    / s lot:7:u:\d+ 99 \d+$/,
  ],
  ['shore on a straight bank', bank, on('shore'), banked],
  ['water inside, land behind', ditch, on('shore'), /^no_shore_frontage /],
  ['diagonal touch only', dots, on('shore'), /^no_shore_frontage /],
  ['bank out of reach', far, on('shore'), /^no_shore_frontage lot:7:u:0 3 \d+ 0$/],
  ['afloat', bank, on('water'), floating],
  ['dry layout', g0, of('small', { paths: lane, placements: lots(3) }), dry],
  ['one place, two squares: north wins the tie', g0, rivals(8), shifted('a 0 -5')],
  ['no room north: west wins the tie', north, rivals(8), shifted('a -5 0')],
  ['square beyond its tolerance', g0, rivals(4), /^plaza_no_room a 5 4$/],
  ['square off an island', moat, alone, shifted('a 0 -10')],
  ['square off a step', terrace, rivals(12), shifted('a 5 0')],
  ['no parallel lane', g0, of('medium', lane2), Boolean],
  ['one step beside public ground', slope, of('large', hills), Boolean],
  ['hull too deep', shelf, hull('water', 6, {}), /^no_usable_frontage /],
  ['overhang on the shallows', shelf, hull('water', 6, { sizeZ: 3 }), Boolean],
  [
    'alongside, its far side afloat',
    shelf,
    hull('water', 7, { sizeX: 1, bankSide: { dx: 1, dz: 0 } }),
    (r) => r.lots.every((l) => l.footprintBounds.maxX - l.footprintBounds.minX === 6),
  ],
  ['overhang over a flush bank', channel(0), hull('water', 6, { minZ: 3, sizeZ: 3 }), Boolean],
  [
    'overhang into a high bank',
    channel(1),
    hull('water', 6, { minZ: 3, sizeZ: 3 }),
    /frontage|lot/,
  ],
  ['hull too deep off a shore', bank, hull('shore', 5, { sizeZ: 2, draftTicks: 1 }), /^no_/],
  // Ground too steep for what is asked of it.
  ['no way up between squares', cliff, of('medium', ends), /^reachability pW$/],
  ['a way up a cliff', cliff, of('medium', way), /^no_legal_route l$/],
  ['a lot across a steep ramp', ramp, one, /^no_non_overlapping_lot lot:7:u:0 1 0$/],
  ['a lot far over its street', trench, one, /^no_non_overlapping_lot lot:7:u:0 1 0$/],
];

for (const [name, grid, input, expect] of cases) {
  const r = F.solveFrontage({ ...input, grid });
  if (expect instanceof RegExp) {
    const e = r.ok ? undefined : r.error;
    const said = [e?.constraint, e?.pathId, e?.lotId, e?.required, e?.bankDistance, e?.available];
    assert.match(said.filter((v) => v !== undefined).join(' '), expect, name);
  } else {
    assert.ok(r.ok, `${name}: ${r.ok ? '' : r.error.constraint}`);
    sound(r, input, grid);
    assert.ok(expect(r, input), name);
  }
}
console.log('worldFrontage tests ok');
