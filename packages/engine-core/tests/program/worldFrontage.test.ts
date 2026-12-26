import assert from 'node:assert/strict';
import { resolveAccessBatch, type AccessRequest } from '../../src/compiler/world/access';
import * as F from '../../src/compiler/world/frontage';

type Ok = Extract<F.FrontageResult, { ok: true }>;
type In = Omit<F.FrontageInput, 'grid'>;
/** A street class of the given width; `more` states what a row is about. */
const cls = (width: number, more: Partial<F.StreetClass> = {}): F.StreetClass => {
  const base = {
    width,
    bend: 2,
    grade: 0.5,
    flight: 8,
    landing: [2, 4] as const,
    setback: [1, 1] as const,
    turnCost: 2,
    span: 32,
    end: [3, 3] as const,
  };
  const bands = { curb: 0, shoulder: width > 2 ? 1 : 0, sidewalk: 0, verge: 0 };
  return { ...base, ...bands, shoreLimit: 0, shoreWish: 0, ...more };
};
const WIDTH = { access: 2, local: 3, central: 5 } as const;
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
/** The cells joined to `from`, a half block at most between neighbours. */
const flood = <C extends F.WalkCell>(cells: ReadonlyMap<string, C>, from: C) => {
  const reached = new Set([from]);
  for (const c of reached)
    for (const d of [-1, 1])
      for (const n of [cells.get(`${c.x + d},${c.z}`), cells.get(`${c.x},${c.z + d}`)])
        if (n && Math.abs(n.y - c.y) <= 1) reached.add(n);
  return reached;
};
/** What holds for every solved world: reachability, names, widths, gaps, joins and lots. */
const sound = (r: Ok, input: In, { water, minX, minZ, sizeX }: F.UsableGrid) => {
  const at = new Map(r.publicCells.map((c) => [`${c.x},${c.z}`, c]));
  for (const c of r.publicCells) {
    const wet = water[(c.z - minZ) * sizeX + c.x - minX];
    assert.ok(!wet || c.surface === 'bridge', `${c.surface} on water at ${c.x},${c.z}`);
  }
  assert.equal(flood(at, r.publicCells[0]!).size, r.publicCells.length, 'reachability');
  const edged = input.paths.every((p) => r.edges.some((e) => e.pathId === p.id));
  const paved = r.publicCells.filter((c) => c.surface === 'plaza').flatMap((c) => c.routeIds);
  const placed = (input.plazas ?? []).every((p) => paved.includes(p.id));
  assert.ok(edged && placed, 'every path is an edge and every plaza is paved');
  // Straight stretches along the grid longer than the street is wide; `t` runs along, `lat` stays.
  const headings = ({ centerline }: F.PublicEdge) =>
    centerline.slice(1).map((c, i) => [c.x - centerline[i]!.x, c.z - centerline[i]!.z] as const);
  const turnsOf = (e: F.PublicEdge) => {
    const way = headings(e);
    return [...way.keys()].filter((i) => i > 0 && String(way[i]) !== String(way[i - 1]));
  };
  const runs = r.edges.flatMap((e) => {
    const way = headings(e);
    const last = e.centerline.length - 1;
    return [...turnsOf(e), last].flatMap((to, k, ends) => {
      const cells = e.centerline.slice(ends[k - 1] ?? 0, to + 1);
      const [dx, dz] = way[to - 1]!;
      if (dx !== 0 && dz !== 0) return [];
      const along = dx !== 0;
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
      // A stretch that forks off shares ground for a few cells.
      const [px, pz] = a.along ? [t, a.lat] : [a.lat, t];
      const forked = (c: F.WalkCell) =>
        Math.max(Math.abs(c.x - px), Math.abs(c.z - pz)) <= a.e.width;
      if (r.edges.some((o) => o !== a.e && o.centerline.some(forked))) continue;
      const wide = strip.filter((s) => s?.routeIds.includes(a.e.pathId));
      assert.equal(wide.length, a.e.width, `width ${a.e.pathId}`);
    }
    for (const b of runs.slice(0, i)) {
      const gap = Math.max(b.lat + b.lo - a.lat - a.hi, a.lat + a.lo - b.lat - b.hi) - 1;
      const own = input.paths.find((p) => p.id === a.e.classPathId)!.street;
      const room = 2 * (F.sideOf(own) + own.setback[0]);
      if (a.along !== b.along || gap >= room) continue;
      const beside = a.t.filter((t) => b.t.includes(t) && a.open(t) && b.open(t));
      assert.ok(beside.length < 2, `side by side ${a.e.pathId} ${b.e.pathId}`);
    }
  }
  // An eighth at a time, and never tighter than the radius of the class.
  for (const e of r.edges) {
    const { bend } = input.paths.find((p) => p.id === e.classPathId)!.street;
    const way = headings(e);
    const turns = turnsOf(e);
    for (const [k, i] of turns.entries()) {
      const [[ax, az], [bx, bz]] = [way[i - 1]!, way[i]!];
      assert.ok(Math.max(Math.abs(ax - bx), Math.abs(az - bz)) === 1, `eighth ${e.pathId}`);
      assert.ok(k === 0 || i - turns[k - 1]! >= (bend * Math.PI) / 4, `bend ${e.pathId}`);
    }
  }
  for (const a of r.edges)
    for (const b of r.edges.filter((e) => e !== a)) {
      let run = 0;
      // Where two lines run on the same cells, one street was laid twice.
      const own = new Set(b.centerline.map((c) => `${c.x},${c.z}`));
      for (const c of a.centerline) {
        const plaza = at.get(`${c.x},${c.z}`)!.surface === 'plaza';
        run = !plaza && own.has(`${c.x},${c.z}`) ? run + 1 : 0;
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
  walked(r, at);
};
/**
 * Every door walks to the frontage of its own lot: over its own walk cells, a half block a step,
 * through no footprint, to a cell of the lot's path within the lot's stations.
 */
const walked = (r: Ok, at: ReadonlyMap<string, F.PublicCell>) => {
  const walk = new Map(r.walk.map((c) => [`${c.x},${c.z}`, c]));
  for (const lot of r.lots.filter((l): l is F.StreetLot => l.support !== 'water')) {
    for (const door of lot.doors) {
      const target = r.publicCells.find((c) => c.id === door.targetId)!;
      assert.ok(target.routeIds.includes(lot.frontPathId), `${door.portId} leaves its street`);
      const { from, to } = lot.interval;
      assert.ok(door.station >= from && door.station <= to, `${door.portId} off the interval`);
      const first = {
        x: door.threshold.x + door.outward.dx,
        z: door.threshold.z + door.outward.dz,
      };
      const here = walk.get(`${first.x},${first.z}`)!;
      const seen = new Set([...flood(walk, here)].map((c) => `${c.x},${c.z}`));
      assert.ok(seen.has(`${target.x},${target.z}`), `${door.portId} has no way to its street`);
      assert.equal(here.y, door.threshold.y, 'level at the door');
      assert.equal(door.climb, door.threshold.y - at.get(`${target.x},${target.z}`)!.y);
    }
    const b = lot.footprintBounds;
    const doorways = new Set(lot.doors.map((d) => `${d.threshold.x},${d.threshold.z}`));
    const inside = r.walk.filter(
      (c) =>
        c.x >= b.minX &&
        c.x <= b.maxX &&
        c.z >= b.minZ &&
        c.z <= b.maxZ &&
        !doorways.has(`${c.x},${c.z}`),
    );
    assert.equal(inside.length, 0, `a walk runs through ${lot.id}`);
  }
};

const path = (id: string, rank: F.PathRank, from?: string, to?: string) => {
  return { id, rank, street: cls(WIDTH[rank]), from, to };
};
const curve = (cover: number) => ({ distance: [0], cover: [cover], between: 'step' as const });
const of = (scale: F.ZoneScale, rest: Partial<In> & Pick<In, 'paths'>, cover = 0.5): In => {
  const zone = { id: 'z', scale, cover: curve(cover), loops: 0 };
  return { seed: 7, tileBlocks: 64, maxCutFill: 2, walkWidth: 1, zone, ...rest };
};
const sq = (id = 'h', x = 0, n = 7) => ({ id, size: [n, n] as const, center: { x, z: 0 } });
const south = { dx: 0, dz: 1 } as const;
/** A door in the middle of the south side, or in the north side behind it. */
const gate = (sizeX: number, sizeZ: number, back = false): F.DoorSocket => ({
  portId: back ? 'back' : 'front',
  x: Math.floor((sizeX - 1) / 2),
  z: back ? 0 : sizeZ - 1,
  y: 0,
  outward: back ? { dx: 0, dz: -1 } : south,
  width: 1,
  headroomTicks: 4,
  swings: true,
});
const lots = (count: number, front?: string, sizeX = 4, sizeZ = 3) => {
  const footprint = { sizeX, sizeZ, face: south, doors: [gate(sizeX, sizeZ)], plinth: 2 };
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
/** Water at tick 0 over a bed eight ticks down: a detour is cheaper than its piers. */
const ford = {
  ...g((x, z) => (x >= 2 && x <= 5 && Math.abs(z) <= 2 ? [0, -8, 1] : [1, 0])),
  waterLevelTicks: new Int32Array(48 * 48),
};
const bed = g((x) => (x >= 2 && x <= 5 ? [0, 4, 1] : [1, 10]));
const deep = { ...bed, waterLevelTicks: bed.heightTicks.map(() => 10) };
const bay = g((x, z) =>
  Math.abs(z) <= 12 && x <= 5 && x >= (Math.abs(z) > 8 ? -10 : 2) ? [0, 0, 1] : [1, 0],
);
const split = g((x, z) => [Math.abs(z) <= 4 && (x <= 4 || x >= 12) ? 1 : 0, 0]);
const strip = g((_, z) => [Math.abs(z) <= 2 ? 1 : 0, 0]);
const reach = (r: Ok, id: string) =>
  Math.max(...r.edges.find((e) => e.pathId === id)!.centerline.map((c) => Math.abs(c.z)));
/** The least cells between two lots that face one way out of the same street. */
const apart = (r: Ok) => {
  const gaps = (r.lots as readonly F.StreetLot[]).flatMap((a, i, all) =>
    all.slice(i + 1).flatMap((b) => {
      const { dx, dz } = a.entryNormal;
      if (a.frontPathId !== b.frontPathId || dx !== b.entryNormal.dx || dz !== b.entryNormal.dz)
        return [];
      const [p, q] = [a.footprintBounds, b.footprintBounds];
      const [along, deep] = dz !== 0 ? (['X', 'Z'] as const) : (['Z', 'X'] as const);
      // Houses of one row: those of another arm stand at another depth.
      if (p[`min${deep}`] > q[`max${deep}`] || q[`min${deep}`] > p[`max${deep}`]) return [];
      return [
        Math.max(p[`min${along}`] - q[`max${along}`], q[`min${along}`] - p[`max${along}`]) - 1,
      ];
    }),
  );
  return Math.min(...gaps);
};
const houses = (r: Ok) => r.lots as readonly F.StreetLot[];
/** Pads are level: the door of each stands at its pad. */
const level = (r: Ok) =>
  houses(r).every((l) => l.padTick === l.entryCell.y && l.doors[0]!.threshold.y === l.padTick);
/** Cells between the street a lot is set from and its footprint. */
const off = (r: Ok, l: F.StreetLot) => {
  const from = r.publicCells.find((c) => c.id === l.frontageId)!;
  return Math.abs(from.x - l.entryCell.x) + Math.abs(from.z - l.entryCell.z) - 1;
};
/** The lots whose street is not one line across their front: it bends or slants there. */
const across = (r: Ok) => {
  const way = new Set(r.publicCells.map((c) => `${c.x},${c.z}`));
  return houses(r).filter(({ entryNormal: { dx, dz }, footprintBounds: b }) => {
    const reached = (t: number) => {
      let d = 1;
      const at = () =>
        dz !== 0
          ? `${t},${(dz > 0 ? b.maxZ : b.minZ) + dz * d}`
          : `${(dx > 0 ? b.maxX : b.minX) + dx * d},${t}`;
      while (d < 24 && !way.has(at())) d += 1;
      return d;
    };
    const [from, to] = dz !== 0 ? [b.minX, b.maxX] : [b.minZ, b.maxZ];
    return new Set(Array.from({ length: to - from + 1 }, (_, i) => reached(from + i))).size > 1;
  }).length;
};
const nearSquare = (r: Ok) =>
  new Set(houses(r).map((l) => l.entryNormal.dz)).size > 1 &&
  houses(r).every((l) => Math.hypot(l.entryCell.x, l.entryCell.z) < 20);
const depth = (b: F.Bounds2) => [-b.minZ, b.maxZ];
const short = (r: Ok) =>
  r.edges.find((e) => e.pathId === 'b')!.centerline.length < 24 &&
  r.squares.some((q) => q.kind === 'end' && q.pathId === 'b');
const joined = (r: Ok, input: In) => {
  assert.deepEqual(F.solveFrontage({ ...input, grid: g0, paths: [...input.paths].reverse() }), r);
  return r.publicCells.some((c) => c.surface === 'crossing');
};
/** A lane whose class may not come within `limit` blocks of the water at z > 3. */
const inland = (limit: number) => {
  const street = cls(2, { shoreLimit: limit });
  return of('small', { paths: [{ ...lane[0]!, street }] });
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
/** A lane whose houses may stand one or two cells off it. */
const shoreLane = [{ ...path('s', 'access'), street: cls(2, { setback: [1, 2] }) }];
const on = (support: F.LotRequest['support'], ask: In['placements'] = lots(3, undefined, 4, 5)) =>
  of('small', { paths: shoreLane, placements: ask.map((p) => ({ ...p, support })) });
const banked = (r: Ok) =>
  houses(r).every(({ bounds: b, footprintBounds: f, entryCell: e, padTick }) => {
    const size = (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1);
    return e.z <= 3 && f.maxZ >= 4 && padTick === 1 && size === 28; // footprint and walk, no yard
  });
const wet = (l: F.LotBoundary) => l.support === 'water' && !l.padTick && l.footprintBounds.minZ > 3;
const box = ({ minX, maxX, minZ, maxZ }: F.Bounds2) => `${minX},${maxX},${minZ},${maxZ}`;
const floating = (r: Ok) => r.lots.every((l) => wet(l) && box(l.bounds) === box(l.footprintBounds));
const above = (r: Ok) =>
  bridged(r) && r.publicCells.every((c) => c.y >= (c.surface === 'bridge' ? 11 : 10));
/** The longest climb of a street centre line that no two level steps break, in steps. */
const climbs = (r: Ok) => {
  const at = new Map(r.publicCells.map((c) => [`${c.x},${c.z}`, c.y]));
  const runs = r.edges.flatMap(({ centerline }) => {
    const ys = centerline.map((c) => at.get(`${c.x},${c.z}`)!);
    const steps = ys.slice(1).map((y, i) => (y === ys[i] ? '.' : '/'));
    return steps.join('').split('..');
  });
  return Math.max(...runs.map((run) => run.replace(/^\.+|\.+$/g, '').length));
};
const rise = g((x) => [1, Math.max(0, Math.min(10, x + 5))]);
const stepped = { ...ends, paths: [{ ...main, street: cls(2, { flight: 4, landing: [2, 3] }) }] };
const land = (i: In) =>
  F.solveFrontage({
    ...i,
    placements: i.placements!.map((p) => ({ ...p, support: 'land' })),
    grid: g0,
  });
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
const cliff = g((x) => [1, x >= 0 ? 12 : 0]);
const ramp = g((_, z) => [1, Math.abs(z) * 3]);
const trench = g((_, z) => [1, z === -1 || z === 0 ? 0 : 16]);
const one = of('small', { paths: lane, placements: lots(1) });
/** One tick up per cell away from the lane: a house three deep spans two ticks. */
const tilt = g((_, z) => [1, Math.abs(z)]);
const plinthed = (plinth: number): In => {
  const [ask] = lots(1);
  return { ...one, placements: [{ ...ask!, footprint: { ...ask!.footprint, plinth } }] };
};
/** Both squares across the river, for a class whose deck reaches `span`. */
const spanning = (span: number) =>
  of('medium', { ...ends, paths: [{ ...main, street: spanned(main.street, span) }] });
const spanned = (street: F.StreetClass, span: number) => ({ ...street, span });
/** The widest break between the rows of bridge cells: the room between two decks. */
const apartDecks = (r: Ok) => {
  const rows = r.publicCells.filter((c) => c.surface === 'bridge').map((c) => c.z);
  const at = [...new Set(rows)].sort((a, b) => a - b);
  return Math.max(0, ...at.slice(1).map((z, i) => z - at[i]!));
};
/** Straight water south of z = 12, and a lane that wishes to run five cells off it. */
const quay = g((_, z) => (z > 12 ? [0, 0, 1] : [1, 0]), 64);
const front = of('small', {
  paths: [{ ...lane[0]!, street: cls(3, { shoreLimit: 1, shoreWish: 5 }) }],
  placements: lots(8, 's', 5, 5),
});
/** Houses north of a lane by the water, looking south over it. */
const facing = (r: Ok) =>
  houses(r).filter((l) => l.entryNormal.dz === 1 && l.footprintBounds.maxZ > -2).length;
/** Houses that name the lane and one of its sides, and which way they then look out of it. */
const sided = (side: 'water' | 'land') => ({
  ...front,
  paths: [{ ...lane[0]!, street: cls(3, { shoreLimit: 1, shoreWish: 8 }) }],
  placements: lots(3, 's', 3, 3).map((ask) => ({ ...ask, side })),
});
const looking = (dz: number) => (r: Ok) => houses(r).every((l) => l.entryNormal.dz === dz);
/** The civic square alone is where the network distance starts. */
const westward = of('medium', ends);
const civicWest = { ...westward, zone: { ...westward.zone, civic: 'pW' } };
const civic = (r: Ok) => {
  const of = (id: string) => r.publicCells.filter((c) => c.routeIds.includes(id));
  const away = of('pE').every((c) => c.networkDistance > 0);
  return away && of('pW').every((c) => c.networkDistance === 0);
};
/** A strip as wide as a square in the west, open land in the east. */
const spit = g((x, z) => [x > 3 || Math.abs(z) <= 3 ? 1 : 0, 0]);
const hosting = of('small', {
  paths: lane,
  plazas: [{ ...sq('h', -12), tolerance: 32 }],
  placements: lots(1, 'h', 9, 9),
});
/** Water wider than any deck of the class, and a square asked across it. */
const sea = g((x) => (x >= 2 && x <= 7 ? [0, 0, 1] : [1, 0]));
const overWide = of('medium', {
  paths: [{ ...main, street: spanned(main.street, 4) }],
  plazas: [sq('pW', -14, 5), { ...sq('pE', 6, 5), tolerance: 24 }],
});
/** A stream, and ground east of it where the asked square cannot lie. */
const beck = g((x, z) =>
  x === 0 || x === 1 ? [0, 0, 1] : [x >= 2 && x <= 9 && Math.abs(z) <= 8 ? 0 : 1, 0],
);
const asked = of('medium', {
  paths: [main],
  plazas: [sq('pW', -14, 5), { ...sq('pE', 4, 5), tolerance: 24 }],
});
/** A stream that runs slantwise between two squares. */
const slant = g((x, z) => (Math.abs(x + z) <= 1 ? [0, 0, 1] : [1, 0]));
type Case = [string, F.UsableGrid, In, RegExp | ((r: Ok, input: In) => boolean)];
const cases: Case[] = [
  ['the water side of a named street', quay, sided('water'), looking(-1)],
  ['the land side of a named street', quay, sided('land'), looking(1)],
  ['distance from the civic square', g0, civicWest, civic],
  ['small: no central', g0, of('small', town), /^central_forbidden_in_small m/],
  ['central, no square', g0, of('medium', { paths: [main] }), /^central_requires_plaza m/],
  ['level pads', slope, of('small', { paths: lane, placements: lots(4) }), level],
  ...(
    [
      [0.35, 9, 1],
      [0.5, 5, 1],
      [1, 0, 2],
    ] as const
  )
    // No branch is left that no house stands on.
    .map(([cover, gap, ways]): Case => {
      const row = of('small', { paths: lane, placements: lots(6, 's', 5, 3) }, cover);
      const kept = (r: Ok) => apart(r) === gap && r.edges.length === ways;
      return [`gap between houses at cover ${cover}`, wide, row, kept];
    }),
  [
    'setback',
    g0,
    of('small', {
      paths: [{ ...lane[0]!, street: cls(2, { setback: [3, 3] }) }],
      placements: lots(2),
    }),
    (r) => houses(r).every((l) => off(r, l) === 3),
  ],
  [
    'bands of a class',
    g0,
    of('medium', {
      ...town,
      paths: [{ ...main, street: cls(5, { curb: 1, sidewalk: 2, verge: 1 }) }],
    }),
    (r) =>
      ['curb', 'shoulder', 'sidewalk', 'verge'].every((b) => r.sides.some((c) => c.band === b)),
  ],
  ['shore clearance', bank, inland(4), (r) => r.publicCells.every((c) => c.z <= -1)],
  ['no shore clearance to give', bank, inland(9), /^no_room_for_width s/],
  ['overflow to streets', g0, full, (r) => new Set(houses(r).map((l) => l.frontPathId)).size > 1],
  ['square first', wide, of('medium', { ...town, placements: lots(6) }), nearSquare],
  ['crossings', g0, of('medium', { ...town, paths: branches }), joined],
  ['branch ends in its square', wide, of('medium', { ...town, paths: branch }), short],
  [
    'square where great streets meet',
    wide,
    of('medium', {
      paths: ['m', 'b1', 'b2'].map((id) => {
        const junction = { size: [5, 5], rank: 'local', arms: 3 } as const;
        return { ...path(id, 'local'), street: cls(3, { junction }) };
      }),
    }),
    (r) => r.squares.some((q) => q.kind === 'junction'),
  ],
  ['no parallel way', g0, of('medium', way), (r) => reach(r, 'l') >= 8],
  [
    'no room',
    strip,
    of('medium', {
      paths: [main, { ...path('b', 'local'), street: cls(3, { bend: 24 }) }],
      plazas: [sq('h', 0, 5)],
    }),
    /^no_room_for_branch b/,
  ],
  ['a long climb takes a landing', rise, of('medium', stepped), (r) => climbs(r) === 4],
  ['a bridge as long as its span', river, spanning(4), bridged],
  ['no bridge longer than its span', river, spanning(3), /^reachability pW$/],
  [
    'no two decks side by side',
    river,
    of('medium', {
      ...ends,
      paths: way.paths.map((p) => ({ ...p, street: spanned(p.street, 12) })),
    }),
    (r) => apartDecks(r) >= 12,
  ],
  ['a row faces the water across its street', quay, front, (r) => facing(r) >= 4],
  ['a square moves to where its house fits', spit, hosting, (r) => r.movedPlazas?.[0]!.dx! > 8],
  ['a square stays where a street reaches', sea, overWide, (r) => !bridged(r)],
  ['a square keeps to its side of the water', beck, asked, (r) => r.movedPlazas?.[0]!.dx! > 0],
  ['a bridge over a slanting stream', slant, of('medium', ends), bridged],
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
  [
    'bank out of reach',
    far,
    { ...on('shore'), paths: [{ ...lane[0]!, street: cls(2, { shoreLimit: 10 }) }] },
    /^no_shore_frontage lot:7:u:0 3 \d+ 0$/,
  ],
  ['afloat', bank, on('water'), floating],
  ['dry layout', g0, of('small', { paths: lane, placements: lots(3) }), dry],
  [
    'houses take the straight',
    g0,
    of('small', { paths: lane, placements: lots(3) }),
    (r) => across(r) <= 1,
  ],
  ['one place, two squares: north wins the tie', g0, rivals(8), shifted('a 0 -5')],
  ['no room north: west wins the tie', north, rivals(8), shifted('a -5 0')],
  ['square beyond its tolerance', g0, rivals(4), /^plaza_no_room a 5 4$/],
  ['square off an island', moat, alone, shifted('a 0 -10')],
  ['square off a step', terrace, rivals(12), shifted('a 5 0')],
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
  ['a lot across a steep ramp', ramp, one, /^uneven_footprint lot:7:u:0 1 0$/],
  ['a lot far over its street', trench, one, /^approach_slope_exceeded lot:7:u:0 1 0$/],
  ['a deep plinth takes a steep ramp', ramp, plinthed(6), Boolean],
  ['a door up its plinth', tilt, plinthed(2), (r) => houses(r)[0]!.doors[0]!.climb !== 0],
  ['no plinth, level ground only', tilt, plinthed(0), /^uneven_footprint lot:7:u:0 1 0$/],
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
/** Ground too small is proven; a search that ends without a layout proves nothing. */
for (const [count, size, code] of [
  [99, 4, 'search_exhausted'],
  [99, 12, 'no_frontage'],
] as const) {
  const input = of('small', { paths: lane, placements: lots(count, 's', size, size) });
  const r = F.solveFrontage({ ...input, grid: g0 });
  assert.equal(r.ok ? '' : r.error.code, code, `${size} by ${size}`);
}
/** A search that ends says how many stand and what bars the ground for the rest. */
for (const [grid, input, barred] of [
  [g0, of('small', { paths: lane, placements: lots(99, 's') }), 'taken'],
  [ramp, one, 'slope'],
  [bank, of('small', { paths: lane, placements: lots(20, 's') }), 'water'],
] as const) {
  const r = F.solveFrontage({ ...input, grid });
  const layout = r.ok ? undefined : r.error.layout;
  assert.ok(layout && layout.stand < layout.asked && layout[barred] > 0, barred);
}
/**
 * A house that names a front takes the stretch the author wrote before any other house does, and
 * keeps it while the street grows; how many stand on extensions is told.
 */
const fronted = (count: number) => {
  const big = { ...lots(2, undefined, 7, 5)[0]!, sourceId: 'big' };
  const paths = [path('m', 'central', 'pW', 'pE')];
  const input = of('medium', { ...ends, paths, placements: [...lots(count, 'm'), big] });
  const r = F.solveFrontage({ ...input, grid: wide });
  assert.ok(r.ok, r.ok ? '' : r.error.constraint);
  const own = houses(r).filter((l) => l.sourceId === 'u');
  const off = r.extended?.find((e) => e.sourceId === 'u')?.count ?? 0;
  const written = own.filter((l) => Math.abs(l.entryCell.x) <= 14 && Math.abs(l.entryCell.z) <= 12);
  return { off, written: written.map((l) => box(l.bounds)) };
};
const [few, many] = [fronted(2), fronted(10)];
assert.equal(few.off, 0);
assert.ok(many.off > 0 && many.written.length === 10 - many.off, 'the rest is told');
assert.ok(
  few.written.every((b) => many.written.includes(b)),
  'growth leaves them standing',
);
/** Every dead end joins another street when the zone says so. */
const looped = of('medium', { ...town, paths: branches });
const stretches = [0, 1].map((loops) => {
  const r = F.solveFrontage({ ...looped, zone: { ...looped.zone, loops }, grid: wide });
  assert.ok(r.ok);
  sound(r, looped, wide);
  return r.effort.stretches;
});
assert.ok(stretches[1]! > stretches[0]!, 'loops close');
/** A door on the ground at `x` that looks east, or west from `y` ticks up. */
const porch = (id: string, x = 0, y = 0, rotation: 0 | 2 = 0): AccessRequest => ({
  placement: { origin: { x, y, z: 0 }, rotation },
  port: {
    portId: id,
    sourceId: id,
    localThreshold: { x: 0, y: 0, z: 0 },
    localOutward: { dx: 1, dz: 0 },
    width: 1,
    headroomTicks: 4,
    swingDepth: 1,
    stoopDepth: 1,
  },
});
const over = (x: number) => ({
  id: 'sill',
  bounds: { minX: x, maxX: x, minZ: 0, maxZ: 0, minY: 3, maxY: 5 },
});
const goalAt = (x: number, z = 0, y = 0, targetId = 't') => ({ targetId, x, y, z });
/** A street eight ticks down across the whole width of a strip. */
const trough = [-1, 0, 1].map((z) => goalAt(2, z, -8, 'low'));
const open = () => ({ groundY: 0, waterY: null });
const ringed = (x: number, z: number) => ({
  groundY: 0,
  waterY: Math.max(Math.abs(x), Math.abs(z)) === 2 ? 1 : null,
});
const sunk = (x: number) => ({ groundY: x === 2 ? -8 : 0, waterY: null });
/** A door that cannot be walked says why, and names what bars it. */
for (const [said, doors, goals, volumes, sample, depth] of [
  ['swing-blocked sill', [porch('a')], [goalAt(3)], [over(1)], open, 5],
  ['headroom-blocked sill', [porch('a')], [goalAt(3)], [over(0)], open, 5],
  ['reservation-conflict a t', [porch('a'), porch('b', 2, 2, 2)], [goalAt(2)], [], open, 5],
  ['unreachable', [porch('a')], [goalAt(3)], [], ringed, 5],
  [
    'unreachable low, street-blocked low',
    [porch('a'), porch('b', 2)],
    [...trough, goalAt(5)],
    [],
    sunk,
    1,
  ],
] as const) {
  const { results } = resolveAccessBatch(
    { bounds: { minX: -5, maxX: 5, minZ: -depth, maxZ: depth }, sample },
    goals,
    volumes,
    doors,
    { seed: 7, maxSupportTicks: 6, walkWidth: 1, maxSearchRadius: 8 },
  );
  const refused = results.flatMap((result) => {
    if (result.ok) return [];
    const by = result.blockers.flatMap((blocker) =>
      'sourceId' in blocker ? blocker.sourceId : [],
    );
    return [[result.reason, ...new Set(by)].join(' ')];
  });
  assert.equal(refused.join(', '), said);
}
console.log('worldFrontage tests ok');
