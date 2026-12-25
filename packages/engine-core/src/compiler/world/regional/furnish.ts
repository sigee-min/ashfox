/**
 * What the edge rules of a zone set along its streets, lots and squares, after whatever the world
 * itself places. A rule walks each line it takes, station by station, at its spacing or density.
 * A prop stands only on free ground, never on a walk or in front of a door, and keeps the rule's
 * clearance from both and from what other rules set. A rule of a wall hangs its things on the face
 * of a drop or a house wall (see mounts), stacked from the top or the foot as far as it reaches.
 */
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldBlockIntent, WorldContentRef } from '../../../project/world/intent';
import { worldBlockHash } from '../../../math/blockHash';
import type { Bounds2, StreetLot } from '../frontage';
import { edgeOf, propOf, sectionOf, squareOf } from './lookup';
import type { LotPlan } from './lots';
import type { Quay } from './quay';
import { measureObject, turned, type ObjectSize } from './measure';
import { blockSalt } from './populate';
import { RESERVED, type Reservations } from './reserve';
import { lotLines, ringLines, rowBeyond, streetLines, type Line, type Slot } from './slots';
import { wallsOf, type Walls } from './mounts';
import { beside, objectAt, placed, take, type Setting } from './spots';
import { cellKey } from './surfaceMix';
import { RegionalFailure, type PlacedObject, type RegionalInput } from './types';

type Rule = ReturnType<typeof edgeOf>;
type Section = ReturnType<typeof sectionOf>;

export interface Furnishing {
  readonly objects: readonly PlacedObject[];
  /** The file of each prop that was set, by its id. */
  readonly kit: ReadonlyMap<string, string>;
}

export interface FurnishContext {
  readonly input: RegionalInput;
  readonly lots: LotPlan;
  readonly reserved: Reservations;
  readonly quay: Quay;
  readonly paths: readonly WorldBlockIntent<'path'>[];
  readonly plazas: readonly WorldBlockIntent<'plaza'>[];
  readonly span: SourceSpan;
}

/** One rule over the lines it takes; `open` names the claims its props may stand on. */
interface Job {
  readonly rule: Rule;
  readonly lines: readonly Line[];
  readonly open: number;
}

interface Kit {
  readonly id: string;
  readonly file: string;
  readonly size: ObjectSize;
}

interface Setter {
  readonly context: FurnishContext;
  readonly job: Job;
  readonly salt: number;
  readonly prop: (ref: WorldContentRef) => Kit;
  /** Cells this rule has taken: its own props may stand side by side. */
  readonly own: Set<string>;
  readonly objects: PlacedObject[];
  readonly kit: Map<string, string>;
  readonly walls: Walls;
  /** Items set so far, which an even order counts on. */
  set: number;
}

const BESIDE = RESERVED.side | RESERVED.hedge;

/**
 * Rules that set single things come first, then runs, then what is scattered. What hangs on a face
 * comes last: it is below the edge and in the way of nothing that stands on it.
 */
const rankOf = ({ attach, spacing, density = 0 }: Rule): number => {
  if (attach === 'wall') return 3;
  return spacing ? 0 : density >= 0.9 ? 1 : 2;
};

const streetJobs = (context: FurnishContext, sections: ReadonlyMap<string, Section>): Job[] => {
  const { input, lots, reserved, span } = context;
  const streets = streetLines(reserved.ground, lots.frontage, context.quay);
  const fronted = lots.frontage.lots.filter(
    (lot): lot is StreetLot => lot.support !== 'water' && sections.has(lot.frontPathId),
  );
  const byClass = new Map(lots.frontage.edges.map((edge) => [edge.pathId, edge.classPathId]));
  const ofLots = fronted.map((lot) => ({
    classPathId: byClass.get(lot.frontPathId) ?? lot.frontPathId,
    lines: lotLines(reserved.ground, lots.frontage, lot),
  }));
  return [...streets].flatMap(([classPathId, own]) => {
    const section = sections.get(classPathId)!;
    const lines = ofLots.filter((entry) => entry.classPathId === classPathId);
    const yards = lines.flatMap((entry) => entry.lines);
    const along = [...own, ...yards.filter((line) => line.at === 'wall_foot')];
    const jobs = section.edges.map((ref): Job => {
      const rule = edgeOf(input.packs, ref, span);
      return { rule, lines: along.filter((line) => rule.at.includes(line.at)), open: BESIDE };
    });
    if (!section.lotEdge) return jobs;
    const rule = edgeOf(input.packs, section.lotEdge, span);
    const fronts = yards.filter((line) => line.at === 'lot');
    return [...jobs, { rule, lines: fronts, open: BESIDE }];
  });
};

/** Every plaza and street square with its frame and the box of its cells. */
const squaresOf = (context: FurnishContext, sections: ReadonlyMap<string, Section>) => {
  const { input, lots, plazas } = context;
  const { publicCells, squares } = lots.frontage;
  const styled = [
    ...plazas.map(({ symbol, style, span }) => {
      const ref = { path: style.packPath, name: style.name };
      return [symbol, squareOf(input.packs, ref, span), span] as const;
    }),
    ...squares.map(({ id, pathId, kind }) => {
      return [id, sections.get(pathId)![kind]!, context.span] as const;
    }),
  ];
  return styled.flatMap(([id, frame, span]) => {
    const own = publicCells.filter((c) => c.surface === 'plaza' && c.routeIds.includes(id));
    if (own.length === 0) return [];
    const xs = own.map((c) => c.x);
    const zs = own.map((c) => c.z);
    const box = {
      minX: Math.min(...xs),
      minZ: Math.min(...zs),
      maxX: Math.max(...xs),
      maxZ: Math.max(...zs),
    };
    return [{ id, frame, box, span }];
  });
};

const squareJobs = (context: FurnishContext, sections: ReadonlyMap<string, Section>): Job[] => {
  const { input, lots, span } = context;
  const { publicCells, walk } = lots.frontage;
  const ways = publicCells.filter((c) => c.surface !== 'plaza');
  const passed = new Set([...ways, ...walk].map((c) => cellKey(c.x, c.z)));
  return squaresOf(context, sections).flatMap(({ id, frame, box }) => {
    let inset = 0;
    const rings = frame.rings.flatMap(({ width, edges, opening }, at) => {
      const depth = inset;
      inset += width;
      const ring: Bounds2 = {
        minX: box.minX + depth,
        minZ: box.minZ + depth,
        maxX: box.maxX - depth,
        maxZ: box.maxZ - depth,
      };
      // A street or walk that meets the square here goes on across the ring.
      const crosses = ({ x, z, away }: Slot) =>
        Array.from({ length: depth + 2 }, (_, k) => k).some((k) =>
          passed.has(cellKey(x + away.dx * k, z + away.dz * k)),
        );
      const lines = ringLines(ring, `${id}:${at}`, crosses, opening);
      return edges.map((ref): Job => {
        const rule = edgeOf(input.packs, ref, span);
        const kind = rule.at.includes('corner') ? 'corner' : 'curb';
        return { rule, lines: lines.filter((line) => line.at === kind), open: RESERVED.street };
      });
    });
    const outside = frame.outside.map((ref): Job => {
      const rule = edgeOf(input.packs, ref, span);
      const sides = [
        { dx: 0, dz: -1 },
        { dx: 1, dz: 0 },
        { dx: 0, dz: 1 },
        { dx: -1, dz: 0 },
      ] as const;
      const lines = sides.map((away, at): Line => {
        const row = rowBeyond(box, away, 1);
        const ends = rule.at.includes('corner') ? [row[0]!, row[row.length - 1]!] : row;
        return {
          at: 'corner',
          pair: `${id}:out:${at}`,
          side: 0,
          stations: ends.map((slot) => [slot]),
        };
      });
      return { rule, lines, open: BESIDE };
    });
    return [...rings, ...outside];
  });
};

const hashAt = ({ salt }: Setter, { x, z }: Slot, draw: number): number =>
  worldBlockHash(x, draw, z, salt);

/** The item a station takes: in one repeating order, or drawn from the seed of its place. */
const itemAt = (setter: Setter, slot: Slot): WorldContentRef => {
  const { items, order } = setter.job.rule;
  const shares = items.flatMap((item) =>
    Array.from({ length: Math.max(1, Math.round(item.weight)) }, () => item.use),
  );
  const at = order === 'even' ? setter.set : hashAt(setter, slot, 1);
  return shares[at % shares.length]!;
};

/** Whether a footprint keeps a clearance from doors, walks and what others set. */
const isFree = (
  { mask, index }: Reservations,
  f: Bounds2,
  clear: number,
  own?: ReadonlySet<string>,
): boolean => {
  for (let z = f.minZ - clear; z <= f.maxZ + clear; z += 1) {
    for (let x = f.minX - clear; x <= f.maxX + clear; x += 1) {
      const at = index(x, z);
      const flags = at < 0 ? 0 : mask[at]!;
      if (flags & (RESERVED.walk | RESERVED.sight)) return false;
      if (flags & RESERVED.taken && !own?.has(cellKey(x, z))) return false;
    }
  }
  return true;
};

/** A prop as a thing of this block symbol. */
const settingOf = (symbol: string, { id, size }: Kit): Setting => ({
  block: { symbol, use: { id } },
  kind: 'prop',
  support: 'land',
  size,
  behaviour: undefined,
});

/** A prop of the rule at a slot, facing the way it borders, if it may stand there. */
const fitted = (setter: Setter, ref: WorldContentRef, slot: Slot): PlacedObject | null => {
  const { context, job, prop } = setter;
  const item = settingOf(`edge:${job.rule.name}`, prop(ref));
  const { x, z, away } = slot;
  const spot = beside(item, x - away.dx, z - away.dz, away);
  const object = objectAt(context.reserved, item, spot, job.open);
  const { reserved } = context;
  const free = object && isFree(reserved, object.footprint, job.rule.clear, setter.own);
  return free ? object : null;
};

const place = (setter: Setter, ref: WorldContentRef, object: PlacedObject): void => {
  const { minX, minZ, maxX, maxZ } = object.footprint;
  for (let z = minZ; z <= maxZ; z += 1)
    for (let x = minX; x <= maxX; x += 1) setter.own.add(cellKey(x, z));
  const { id, file } = setter.prop(ref);
  setter.kit.set(id, file);
  setter.objects.push(take(setter.context.reserved, object));
  setter.set += 1;
};

/** The stations of a line that the rule's spacing or density picks, by their number. */
const picked = (setter: Setter, { stations }: Line): number[] => {
  const { spacing, density = 0, group } = setter.job.rule;
  const [least, most] = group;
  const out: number[] = [];
  const draw = (at: number, kind: number, from: number, to: number) =>
    from + (hashAt(setter, stations[at]![0]!, kind) % (Math.round(to - from) + 1));
  if (spacing) {
    const [near, far] = spacing;
    for (let at = near >> 1; at < stations.length; at += draw(at, 2, near, far)) out.push(at);
    return out;
  }
  // Groups start often enough that the share of stations built on is the density.
  const starts = density >= 1 ? 1 : density / ((least + most) / 2);
  for (let at = 0; at < stations.length;) {
    if (hashAt(setter, stations[at]![0]!, 3) / 0x1_0000_0000 >= starts) {
      at += 1;
      continue;
    }
    const size = draw(at, 4, least, most);
    for (let k = 0; k < size && at < stations.length; k += 1) out.push((at += 1) - 1);
  }
  return out;
};

/**
 * The stations to try for a due one: itself, then ever farther to both sides, as far as the two
 * distances of a spacing lie apart. A lamp due before a door moves along instead of being lost.
 */
const around = ({ spacing }: Rule, at: number): number[] => {
  const loose = spacing ? Math.round(spacing[1] - spacing[0]) : 0;
  return [at, ...Array.from({ length: loose }, (_, k) => [at + k + 1, at - k - 1]).flat()];
};

/** Whether a walk, a door or another thing is within the rule's clearance along a face. */
const freeAlong = ({ context, job, own }: Setter, { x, z, away }: Slot): boolean => {
  const { mask, index } = context.reserved;
  const { clear } = job.rule;
  for (let k = -clear; k <= clear; k += 1) {
    const [atX, atZ] = [x - k * away.dz, z + k * away.dx];
    const cell = index(atX + away.dx, atZ + away.dz);
    const flags = cell < 0 ? 0 : mask[cell]!;
    if (flags & (RESERVED.walk | RESERVED.sight)) return false;
    if (flags & RESERVED.taken && !own.has(cellKey(atX, atZ))) return false;
  }
  return true;
};

/** A thing outside one anchor, with the face that every cell of its footprint finds there. */
const faced = (setter: Setter, ref: WorldContentRef, anchor: Slot, onHouse: boolean) => {
  const { context, job, prop, walls } = setter;
  const { from, clear } = job.rule;
  const found = prop(ref);
  const item = settingOf(`edge:${job.rule.name}`, found);
  const spot = beside(item, anchor.x, anchor.z, anchor.away);
  const object = placed(item, spot, 0, turned(found.size, spot.facing));
  const { minX, minZ, maxX, maxZ } = object.footprint;
  const { mask, index } = context.reserved;
  let [low, high] = [-Infinity, Infinity];
  for (let z = minZ; z <= maxZ; z += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const at = index(x, z);
      if (at < 0 || mask[at]! & RESERVED.taken) return null;
      const face = walls.face({ x, z }, anchor.away, onHouse, from === 'top', clear);
      if (!face) return null;
      [low, high] = [Math.max(low, face.low), Math.min(high, face.high)];
    }
  }
  return { object, low, high, heightTicks: found.size.heightTicks };
};

/**
 * The things that hang at a slot: the prop, stacked as often as the drawn reach and the height of
 * the face take it. Empty where no face is, or something is within the clearance along it.
 */
const hung = (
  setter: Setter,
  ref: WorldContentRef,
  slot: Slot,
  onHouse: boolean,
): PlacedObject[] => {
  const { from, reach } = setter.job.rule;
  for (const anchor of setter.walls.anchors(slot, onHouse)) {
    const face = faced(setter, ref, anchor, onHouse);
    if (!face) continue;
    if (!freeAlong(setter, anchor)) return [];
    const { object, low, high, heightTicks } = face;
    const [least, most] = reach!;
    const drawn = 2 * least + (hashAt(setter, slot, 5) % (Math.round(2 * (most - least)) + 1));
    const count = Math.min(Math.floor((high - low) / heightTicks), Math.ceil(drawn / heightTicks));
    return Array.from({ length: Math.max(0, count) }, (_, k) => {
      const y = from === 'top' ? high - (k + 1) * heightTicks : low + k * heightTicks;
      return { ...object, id: `${object.id}:${k}`, origin: { ...object.origin, y } };
    });
  }
  return [];
};

/** Hangs at the first slot of a station whose face takes a thing. */
const hangAt = (setter: Setter, station: readonly Slot[], onHouse: boolean): boolean => {
  for (const slot of station) {
    const ref = itemAt(setter, slot);
    const [first, ...rest] = hung(setter, ref, slot, onHouse);
    if (!first) continue;
    place(setter, ref, first);
    setter.objects.push(...rest);
    // The rule's own things along the face are no hindrance to the next.
    setter.own.add(cellKey(slot.x, slot.z));
    return true;
  }
  return false;
};

/** Hangs a rule of a wall at the picked stations of a line. */
const hangLine = (setter: Setter, line: Line, numbers: readonly number[]): void => {
  const onHouse = line.at === 'wall_foot';
  for (const due of numbers)
    around(setter.job.rule, due).some((at) => hangAt(setter, line.stations[at] ?? [], onHouse));
};

/** Sets the rule at the stations of a line; a run ends in a post at both ends when it has one. */
const setLine = (setter: Setter, line: Line, numbers: readonly number[]): void => {
  const found = numbers.flatMap((due) => {
    for (const at of around(setter.job.rule, due)) {
      const slot = line.stations[at]?.find((s) => fitted(setter, itemAt(setter, s), s) !== null);
      if (slot) return [slot];
    }
    return [];
  });
  const { post } = setter.job.rule;
  const touches = (a: Slot, b: Slot | undefined) =>
    b !== undefined && Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z)) === 1;
  for (const [n, slot] of found.entries()) {
    const end = post && !(touches(slot, found[n - 1]) && touches(slot, found[n + 1]));
    const ref = end ? post : itemAt(setter, slot);
    const object = fitted(setter, ref, slot);
    if (object) place(setter, ref, object);
  }
};

/** Steps from each cell to water, as far as a street looks for it. */
const WATER_REACH = 24;
const waterSteps = ({ ground }: Reservations) => {
  const { sizeX, water } = ground.grid;
  const steps = Int32Array.from(water, (wet) => (wet ? 0 : WATER_REACH));
  for (const way of [1, -1]) {
    for (let at = way > 0 ? 0 : steps.length - 1; at >= 0 && at < steps.length; at += way) {
      const column = at % sizeX;
      const next = column === (way > 0 ? 0 : sizeX - 1) ? undefined : steps[at - way];
      const before = steps[at - way * sizeX];
      steps[at] = Math.min(steps[at]!, (next ?? WATER_REACH) + 1, (before ?? WATER_REACH) + 1);
    }
  }
  return steps;
};

/**
 * The lines of a job with the stations each takes: both sides as they come, one of the two in turn,
 * or the one nearer to or farther from water.
 */
const turns = (setter: Setter, wetness: (line: Line) => number) => {
  const { lines, rule } = setter.job;
  const all = lines.map((line) => ({ line, numbers: picked(setter, line) }));
  if (rule.side === 'both') return all;
  const pairs = new Map<string, typeof all>();
  for (const entry of all) {
    const pair = pairs.get(entry.line.pair) ?? [];
    pairs.set(entry.line.pair, pair);
    pair.push(entry);
  }
  return [...pairs.values()].flatMap((pair) => {
    if (pair.length === 1) return pair;
    if (rule.side === 'alternate')
      return pair.map(({ line, numbers }) => ({
        line,
        numbers: numbers.filter((_, k) => k % 2 === (line.side < 0 ? 0 : 1)),
      }));
    const [a, b] = pair.map((entry) => wetness(entry.line));
    // On a tie neither side is the water side.
    if (a === b) return rule.side === 'land' ? pair : [];
    const nearer = a! < b! ? 0 : 1;
    return [pair[rule.side === 'water' ? nearer : 1 - nearer]!];
  });
};

/**
 * The one object in the middle of each square that states one, set before what the rules set. It
 * keeps the bypass free inside the rings; where a door walk takes the middle it moves as little as
 * it must.
 */
const setCentres = (
  context: FurnishContext,
  sections: ReadonlyMap<string, Section>,
  prop: (ref: WorldContentRef) => Kit,
): Setter['objects'] => {
  const { reserved } = context;
  return squaresOf(context, sections).flatMap(({ id, frame, box, span }) => {
    const { center, bypass, rings } = frame;
    if (!center) return [];
    const found = prop(center);
    const { size } = found;
    const item = settingOf('edge:center', found);
    const inset = bypass + rings.reduce((sum, ring) => sum + ring.width, 0);
    const spare = {
      x: box.maxX - box.minX + 1 - 2 * inset - size.sizeX,
      z: box.maxZ - box.minZ + 1 - 2 * inset - size.sizeZ,
    };
    const spots = Array.from({ length: Math.max(0, spare.x + 1) }, (_, dx) =>
      Array.from({ length: Math.max(0, spare.z + 1) }, (_, dz) => ({ dx, dz })),
    ).flat();
    const off = ({ dx, dz }: (typeof spots)[number]) =>
      Math.abs(2 * dx - spare.x) + Math.abs(2 * dz - spare.z);
    for (const spot of spots.sort((a, b) => off(a) - off(b))) {
      const at = { x: box.minX + inset + spot.dx, z: box.minZ + inset + spot.dz };
      const facing = { dx: 0, dz: 1 } as const;
      const object = objectAt(reserved, item, { ...at, facing }, RESERVED.street);
      if (object && isFree(reserved, object.footprint, 0)) return [take(reserved, object)];
    }
    const message = `Square "${id}" has no room for its centre with ${bypass} blocks round it.`;
    throw new RegionalFailure({ code: 'world.no-room', message, span });
  });
};

export const furnishZone = (context: FurnishContext): Furnishing => {
  const { input, lots, reserved, paths, span } = context;
  const sections = new Map(
    paths.map((path) => [path.symbol, sectionOf(input.packs, path.street, path.span)]),
  );
  const jobs = [...streetJobs(context, sections), ...squareJobs(context, sections)]
    // A face is where the ground drops and where a house stands behind its wall foot.
    .map((job) => {
      if (job.rule.attach !== 'wall') return job;
      const lines = job.lines.filter((line) => line.at === 'drop' || line.at === 'wall_foot');
      return { ...job, lines };
    })
    .filter(({ rule }) => rule.attach !== 'overhead')
    .sort((a, b) => rankOf(a.rule) - rankOf(b.rule) || (a.rule.name < b.rule.name ? -1 : 1));
  const kits = new Map<string, Kit>();
  const prop = (ref: WorldContentRef): Kit => {
    const { id, file } = propOf(input.packs, ref, span);
    let found = kits.get(id);
    if (!found) {
      const size = measureObject(input.objectOf(file), input.intent.block / 1000);
      kits.set(id, (found = { id, file, size }));
    }
    return found;
  };
  const steps = waterSteps(reserved);
  const walls = wallsOf(reserved, lots.structures, lots.houses);
  const wetness = ({ stations }: Line): number => {
    const sum = stations.reduce((total, [slot]) => {
      const at = reserved.index(slot!.x, slot!.z);
      return total + (at < 0 ? WATER_REACH : steps[at]!);
    }, 0);
    return Math.round(sum / stations.length);
  };
  const objects = setCentres(context, sections, prop);
  const kit = new Map([...kits.values()].map(({ id, file }) => [id, file]));
  for (const job of jobs) {
    const salt = blockSalt(job.rule.name, input.intent.seed);
    const own = new Set<string>();
    const setter: Setter = { context, job, salt, prop, own, objects, kit, walls, set: 0 };
    const set = job.rule.attach === 'wall' ? hangLine : setLine;
    for (const { line, numbers } of turns(setter, wetness)) set(setter, line, numbers);
  }
  return { objects, kit };
};
