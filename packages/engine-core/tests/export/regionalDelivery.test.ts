import assert from 'node:assert/strict';
import * as THREE from 'three';
import { mkdtempSync, readFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { decodeVoxelRayPayload } from '../../../library/sdk/spec/voxelGi';
import { ASUB_WIRE } from '../../../library/sdk/spec/worldWire';
import { answerRegionalCase } from '../../../library/sdk/spec/regionalMovement';
import vectors from '../../../library/sdk/spec/regionalVectors.json';
import { createRegionalInteriors } from '../../../library/sdk/three/core/regionalInteriors';
import { createRegionalDraw } from '../../../library/sdk/three/core/regionalDraw';
import { createRegionalShore } from '../../../library/sdk/three/core/regionalShore';
import { openRegionalSource } from '../../../library/sdk/three/core/regionalSource';
import { createRegionalTileReader } from '../../../library/sdk/three/core/regionalTile';
import { createRegionalStream } from '../../../library/sdk/three/core/regionalStream';
import { regionalFacts } from '../../src/export/regionalFacts';
import * as regional from '../../src/compiler/world/regional';
import { exteriorSampler, normalizeTerrain } from '../../src/compiler/world/regions';
import { sampleBaseTicks } from '../../src/compiler/world/regions/catchment';
import { propagateBlockLight } from '../../src/lighting/voxelLight';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { createColumns } from '../../src/export/targets/gltf/world/regional/columns';
import { reduceColumns } from '../../src/export/targets/gltf/world/regional/reduce';
import { buildRayPayload } from '../../src/export/targets/gltf/world/regional/bricks';
import { CELL_FLAG } from '../../src/export/targets/gltf/world/regional/types';
import { createRecordScope } from '../../src/project/stdlib/records';
import * as wi from '../../src/project/world/intent';
import { decodePrimitive, parseGlb, readAccessor } from '../support/glb';
import { registerTest } from '../support/pending';
import {
  KIT,
  WORLD,
  structureOf,
  access,
  ground,
  load,
  post,
  gridOf,
  scope,
  built,
  cube,
  hosted,
  NEAR,
  deliveryWorld,
  ready,
} from '../support/regionaldelivery';

/** What a regional world delivers, and how the runtime reads and streams it (#3720). */
// Every block is drawn, also one tagged for interiors such as the lantern on this post.
const { bounds: lit, interior: outdoors } = structureOf('a/beacon.ashfox');
assert.equal(lit.max[1] - lit.min[1], 2);
assert.ok(!outdoors, 'a lamp out of doors loads as an inside');
// A coarse column is one body's: a stream mouth does not lift the sea beside it, at any level.
/** Four columns of `[ground, water, kind]`; a water under its ground is dry. */
const four = (cells: readonly (readonly number[])[]) => {
  const columns = createColumns(2, 0);
  cells.forEach(([ground, water, kind], at) => {
    [columns.ground[at], columns.water[at], columns.waterKind[at]] = [ground!, water!, kind!];
  });
  return columns;
};
const [sea, mouth, bank] = [
  [7, 8, 3],
  [8, 9, 1],
  [9, 0, 0],
] as const;
const near = [
  [mouth, mouth, bank, sea],
  [sea, sea, sea, sea],
  [mouth, mouth, mouth, mouth],
  [sea, bank, mouth, mouth],
].map(four);
const once = reduceColumns(near, 1).columns;
const twice = reduceColumns([once, once, once, once], 2).columns;
assert.deepEqual(
  [once, twice].map(({ ground, water, waterKind }) => [[...ground], [...water], [...waterKind]]),
  [
    [
      [7, 7, 8, 7],
      [8, 8, 9, 8],
      [3, 3, 1, 3],
    ],
    [
      [7, 7, 7, 7],
      [8, 8, 8, 8],
      [3, 3, 3, 3],
    ],
  ],
  'a coarse column mixes two bodies',
);
/** The half metres a face covers on one axis. */
const range = (face: number[][], axis: number): number[] => {
  const low = Math.round(Math.min(...face[axis]!) * 2);
  return Array.from({ length: Math.round(Math.max(...face[axis]!) * 2) - low }, (_, i) => low + i);
};
/** The half-metre cells of an upright face across `axis`, by their place in the world. */
const cellsOf = (face: number[][], axis: number): string[] => {
  const at = `${axis}/${Math.round(face[axis]![0]! * 2)}`;
  return range(face, 2 - axis).flatMap((u) => range(face, 1).map((y) => `${at}/${u}/${y}`));
};
/**
 * Each planned thing is delivered once; borders are closed once and split at the neighbour.
 * Returns the kinds of water each wet tile shows, read by the indices of its vertices.
 */
const check = (directory: string, plan: regional.RegionalPlan): Map<string, string> => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header, tiles } = spec.readRegionalIndex(text);
  const file = readFileSync(join(directory, header.scene.path), 'utf8');
  const scene = JSON.parse(file) as spec.RegionalScene;
  const wet = new Map<string, string>();
  const { minTx, minTz, maxTx, maxTz } = header.bounds;
  const delivered: string[] = [];
  const byTile = new Map<string, spec.RegionalPlacement[]>();
  /** Each cell of a finest border plane: for each tile that walls it, whether it holds it back. */
  const cells = new Map<string, boolean[]>();
  /** Half-metre squares of the finest level faces, `x/z/y`. */
  const level = new Set<string>();
  const halls: spec.RegionalPlacement[] = [];
  const cellars: number[][] = [];
  let lowest = Infinity;
  const planned = Array.from({ length: (maxTx - minTx) * (maxTz - minTz) }, (_, i) => {
    const tile = { tx: minTx + (i % (maxTx - minTx)), tz: minTz + Math.floor(i / (maxTx - minTx)) };
    return regional.regionalTile(plan, tile);
  });
  const land = new Map<string, number>();
  for (const { terrain: t, heights } of planned)
    heights.forEach((y, i) =>
      land.set(`${t.minX + (i % t.tileBlocks)},${t.minZ + Math.floor(i / t.tileBlocks)}`, y),
    );
  for (const [key, tile] of tiles) {
    const pack = readFileSync(join(directory, tile.pack.path));
    const cut = (name: string) =>
      pack.subarray(tile.sections[name]!.offset).subarray(0, tile.sections[name]!.length);
    const json = tile.sections.placements ? cut('placements').toString() : '[]';
    const placed = JSON.parse(json) as spec.RegionalPlacement[];
    if (!tile.level) {
      delivered.push(...placed.map(({ id }) => id));
      halls.push(...placed.filter((p) => header.archetypes[p.archetype]!.id === 'kit.hall'));
    }
    const { doc, bin } = parseGlb(cut('mesh'));
    const { positions, indices } = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
    const primitives = doc.meshes?.[0]?.primitives ?? [];
    const water = primitives.filter((p) => doc.materials![p.material!]!.extras?.ashfoxWater);
    assert.ok(water.length <= 1 && primitives.length - water.length <= 1, `${key}: draws`);
    for (const primitive of water) {
      const { attributes, material, indices: order } = primitive;
      assert.equal(doc.materials![material!]!.extras!.ashfoxWater!.bodyIndex, undefined);
      const uv1 = readAccessor(doc, bin, attributes.TEXCOORD_1!);
      const named = [...readAccessor(doc, bin, order!)].map((vertex) =>
        Math.floor(uv1[vertex * 2 + 1]! * spec.REGIONAL_WATER_BODY_SCALE + 0.5),
      );
      assert.ok(
        named.every((body, i) => body === named[i - (i % 3)]),
        `${key}: a face of two bodies`,
      );
      // The coast states sea = 4m: no tile, fine or coarse, draws the sea above it.
      const mesh = decodePrimitive(doc, bin, doc.nodes[0]!, primitives.indexOf(primitive));
      const risen = mesh.indices.filter(
        (vertex, i) =>
          scene.water[named[i]!]!.kind === 'ocean' && mesh.positions[vertex * 3 + 1]! > 4.25,
      );
      assert.equal(risen.length, 0, `${key}: the sea stands above its level`);
      const kinds = [...new Set(named)].map((body) => scene.water[body]!.kind);
      wet.set(key, kinds.sort().join());
    }
    byTile.set(key, placed);
    // Six indices to a face of the voxel grid, in the order the index list holds them.
    const faces = Array.from({ length: indices.length / 6 }, (_, i) => {
      const corners = [...indices.subarray(i * 6, i * 6 + 6)];
      return [0, 1, 2].map((axis) => corners.map((c) => positions[c * 3 + axis]!));
    });
    // Feet by the meshes a runtime draws: ground and cellar floors lie on a level face.
    if (tile.sections.height) {
      for (const face of faces.filter((f) => !range(f, 1).length)) {
        const y = Math.round(face[1]![0]! * 2);
        for (const x of range(face, 0)) for (const z of range(face, 2)) level.add(`${x}/${z}/${y}`);
      }
      const side = header.tileBlocks;
      const column = (cell: number) =>
        [tile.x * side + (cell % side), tile.z * side + Math.floor(cell / side)] as const;
      const on = ([x, z]: readonly [number, number], y: number) =>
        level.has(`${2 * x}/${2 * z}/${y}`);
      const sub = tile.sections.sub ? cut('sub') : pack.subarray(0, 0);
      const dug = new Set<number>();
      for (let at = ASUB_WIRE.headerBytes; at < sub.length; at += ASUB_WIRE.recordBytes) {
        const cell = sub.readUInt16LE(at + ASUB_WIRE.cellOff);
        const floor = sub.readFloatLE(at + ASUB_WIRE.floorOff) * 2;
        const top = sub.readFloatLE(at + ASUB_WIRE.ceilingOff) * 2;
        const inside = Array.from({ length: top - floor - 1 }, (_, i) => floor + 1 + i);
        const clear = top - floor >= 4 && !inside.some((y) => on(column(cell), y));
        assert.ok(on(column(cell), floor) && clear, `no standing room in ${key} at ${cell}`);
        const lit = sub.readUInt8(at + ASUB_WIRE.skyOff);
        assert.ok(lit <= 8, `the cellar at ${column(cell)} in ${key} sees ${lit} of the sky`);
        cellars.push([...column(cell), top]);
        dug.add(cell);
      }
      for (let cell = 0; cell < side * side; cell += 1) {
        const y = cut('height').readInt16LE(cell * 2);
        const planned = land.get(String(column(cell)));
        assert.ok(dug.has(cell) || y === planned, `other ground in ${key} at ${cell}`);
        assert.ok(dug.has(cell) || on(column(cell), y), `no ground in ${key} at ${cell}`);
        lowest = Math.min(lowest, y);
      }
    }
    // Coarse levels too: the ground drawn lies within the planned ground it covers.
    const [side, wide] = [header.tileBlocks, 2 ** tile.level];
    const out = (at: number, min: number, max: number) => at < min * side || at >= max * side;
    const flat = new Set(
      faces
        .filter((f) => tile.level && !range(f, 1).length)
        .flatMap((f) => {
          const zs = range(f, 2).filter((z) => !out(z / 2, minTz, maxTz));
          const xs = range(f, 0).filter((x) => !out(x / 2, minTx, maxTx));
          return xs.flatMap((x) => zs.map((z) => [x, z, f] as const));
        })
        .map(([x, z, f]) => `${x},${z},${Math.round(f[1]![0]! * 2)}`),
    );
    for (let cell = 0; cell < (tile.level ? side * side : 0); cell += 1) {
      const u = (tile.x * side + (cell % side)) * wide;
      const v = (tile.z * side + Math.floor(cell / side)) * wide;
      if (out(u, minTx, maxTx) || out(v, minTz, maxTz)) continue;
      const columns = Array.from(
        { length: wide * wide },
        (_, i) => `${u + (i % wide)},${v + Math.floor(i / wide)}`,
      );
      const under = columns.flatMap((at) => land.get(at) ?? []);
      const low = Math.min(...under);
      const stands = Array.from({ length: Math.max(...under) - low + 1 }, (_, i) => low + i);
      const drawn = !under.length || stands.some((y) => flat.has(`${2 * u},${2 * v},${y}`));
      assert.ok(drawn, `no planned ground in ${key} at ${u}, ${v}`);
    }
    const span = header.tileBlocks * 2 ** tile.level * header.blockMeters;
    let drawn = tile.closing.east.first;
    spec.REGIONAL_SIDES.forEach((name, side) => {
      const [axis, end] = [side & 2, 1 - (side & 1)];
      const plane = (axis ? tile.z : tile.x) * span + end * span;
      const onPlane = (f: number[][]) => f[axis]!.every((v) => Math.abs(v - plane) < 0.1);
      const { first, count } = tile.closing[name];
      const held = faces.slice(first / 6, (first + count) / 6);
      const placed = first === drawn && held.every(onPlane) && (!count || !tile.level);
      assert.ok(placed, `closing walls out of place at ${name} of ${key}`);
      drawn += count;
      const walls = faces.filter(onPlane);
      const floored = walls.filter((w) => range(w, 1).includes(header.floorTick));
      const shut = new Set(floored.flatMap((w) => range(w, 2 - axis)));
      const inward = Math.round((plane + (end ? -1 : 1) * (span / header.tileBlocks / 2)) * 2);
      const beside = faces.filter((f) => range(f, axis).includes(inward));
      const open = beside.flatMap((f) => range(f, 2 - axis)).filter((u) => !shut.has(u));
      assert.deepEqual(open, [], `open border at ${name} of ${key}`);
      const beyond = [tile.x, tile.z];
      beyond[axis / 2]! += end ? 1 : -1;
      // Beside a coarser tile the wall of one side shows alone.
      for (const wall of !tile.level && tiles.has(`0/${beyond.join('/')}`) ? walls : []) {
        const holds = held.includes(wall);
        for (const at of cellsOf(wall, axis)) cells.set(at, [...(cells.get(at) ?? []), holds]);
      }
    });
    assert.equal(drawn, indices.length, 'the closing walls end the index list');
  }
  for (const [at, held] of cells) {
    assert.deepEqual(
      held,
      held.length > 1 ? [true, true] : [false],
      `${at} is not cut as it should`,
    );
  }
  assert.ok([...cells.values()].flat().includes(true), 'no closing wall');
  // A parent holds every placement of its children.
  for (const [key, { level, x, z }] of [...tiles].filter(([, tile]) => tile.level)) {
    const under = [0, 1, 2, 3].flatMap((c) => {
      const child = spec.regionalTileKey(level - 1, 2 * x + (c & 1), 2 * z + (c >> 1));
      return byTile.get(child) ?? [];
    });
    under.sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(byTile.get(key), under, `placements of ${key}`);
  }
  const ids = planned.flatMap((tile) => [...tile.structures, ...tile.objects].map(({ id }) => id));
  assert.deepEqual(delivered.sort(), ids.sort(), 'delivered ids');
  // Every body of the scene has water that names it: this coast has a sea, a lake and a stream.
  const shown = new Set([...wet.values()].flatMap((kinds) => kinds.split(',')));
  assert.deepEqual([...shown].sort(), ['lake', 'ocean', 'river']);
  assert.ok(scene.water.length <= spec.REGIONAL_WATER_BODY_CAPACITY);
  assert.ok(
    [...wet.values()].some((kinds) => kinds.includes(',')),
    'no draw holds two bodies',
  );
  const lamps = header.archetypes.flatMap((a) => (a.lights ?? []).map((l) => `${a.id} ${l.when}`));
  const lit = ['kit.hall interior', 'kit.hall night', 'kit.post night'];
  assert.deepEqual([...new Set(lamps)].sort(), lit, 'lamps');
  const floored = [...tiles.values()].some((t) => t.sections.sub);
  assert.ok(header.rootLevel && floored, 'no parent or cellar floor');
  // Four children or none, and the ends cover the roots once, far enough past the bounds.
  const ends = [...tiles.values()].filter((t) => !t.children);
  assert.ok([...tiles.values()].every((t) => !t.children || t.children === 15));
  const covered = ends.reduce((sum, t) => sum + 4 ** t.level, 0);
  assert.equal(covered, 4 * 4 ** header.rootLevel, 'the roots are not covered once');
  const hemmed = [...tiles.values()].filter((t) => !t.level && t.neighbours === 255);
  const within = hemmed.filter((t) => t.x >= minTx && t.x < maxTx && t.z >= minTz && t.z < maxTz);
  assert.equal(within.length, (maxTx - minTx) * (maxTz - minTz), 'the bounds meet a parent');
  // 96 m of travel and 107 pixels per unit over a rise of 52 m reach 5660 m, so level 7.
  assert.equal(header.rootLevel, 7, 'the ground does not end where the coverage says');
  assert.ok(lowest < 0, 'no ground below zero');
  // Each hall has its cellar under its own ground, at a whole or a half block.
  for (const p of halls) {
    const own = cellars.some(([x, z, top]) => Math.hypot(x! - p.x, z! - p.z) < 8 && top === p.y);
    assert.ok(own, `no cellar under the hall at ${p.x},${p.y / 2},${p.z}`);
  }
  return wet;
};
const readBack = async (root: string): Promise<void> => {
  let flip = false;
  for (const ranges of [true, false]) {
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const file = readFileSync(join(root, url));
      const range = new Headers(init?.headers).get('Range')?.match(/(\d+)-(\d+)/);
      const body = range && ranges ? file.subarray(Number(range[1]), Number(range[2]) + 1) : file;
      if (flip) body[0]! ^= 1;
      return new Response(body, { status: body === file ? 200 : 206 });
    }) as typeof fetch;
    const source = await openRegionalSource('current.json', { fetchFn });
    if (ranges) await streamed(source.index);
    for (const tile of source.index.tiles.values()) {
      await source.sections(tile, Object.keys(tile.sections));
    }
    // Water that names a body the scene does not have is refused by name.
    await assert.rejects(async () => {
      const { read } = createRegionalTileReader(source, 0);
      for (const tile of source.index.tiles.values())
        await read(tile, new AbortController().signal);
    }, /Regional tile_[0-9_-]+: water body 0, the scene has 0/);
    flip = true;
    const [first] = source.index.tiles.values();
    await assert.rejects(source.sections(first!, ['mesh']), /not the bytes/, 'a changed byte');
    flip = false;
  }
};
const streamed = async (index: spec.RegionalIndex): Promise<void> => {
  const drawn = new Set<spec.RegionalTileRecord>();
  let [loads, clock] = [0, 0];
  const host = {
    requestBytes: () => 1,
    load: async (tile: spec.RegionalTileRecord) => ((loads += 1) % 3 ? tile : assert.fail('lost')),
    residentBytes: () => 1,
    mount: (tile: spec.RegionalTileRecord) => tile,
    show: (tile: spec.RegionalTileRecord, on: boolean) => void drawn[on ? 'add' : 'delete'](tile),
    release: (tile: spec.RegionalTileRecord) => assert.ok(!drawn.has(tile), 'released in view'),
  };
  const room = 2 * index.tiles.size;
  const bounds = { requests: 2, requestBytes: 1, uploads: 1, uploadBytes: 1, residentBytes: room };
  const stream = createRegionalStream(index, host, bounds, () => (clock += 1000));
  const finest = [...index.tiles.values()].filter((tile) => tile.level === 0);
  for (const x of [0, -96, 96, 5000, 0]) {
    const reach = x === 0 ? 999 : 3;
    stream.retarget([x, 0], reach);
    for (let frame = 0; frame < room; frame += 1) {
      stream.step(() => 0);
      for (const { x: tx, z } of drawn.size > 0 ? finest : []) {
        const over = [...drawn].filter((t) => t.x === tx >> t.level && t.z === z >> t.level);
        assert.equal(over.length, 1, `${tx}/${z} is drawn ${over.length} times`);
      }
      await new Promise((done) => setImmediate(done));
    }
    const shown = [...drawn].map((t) => spec.regionalTileKey(t.level, t.x, t.z)).sort();
    assert.deepEqual(shown, spec.selectRegionalTiles(index, [x, 0], reach).sort(), `eye ${x}`);
  }
};
/** The inside of a hall is a file and a list of models, and one model is stored once. */
const insides = (directory: string): readonly spec.RegionalArchetype[] => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header } = spec.readRegionalIndex(text);
  const hall = header.archetypes.find(({ id }) => id === 'kit.hall')!;
  const roles = hall.files.map(({ role }) => role);
  assert.deepEqual(roles, ['exterior.glb', 'interior.glb']);
  const { props } = hall.interior!;
  const [x, z] = hall.pivot;
  assert.deepEqual(
    props.map(({ position }) => position.join()).sort(),
    built.props.map(({ position: [px, py, pz] }) => [px - x, py, pz - z].join()).sort(),
  );
  const models = [...new Set(props.map((prop) => prop.archetype))];
  assert.equal(models.length, 2, 'one archetype for one model');
  const [named, none] = [models[0], header.archetypes.length].map((at) => `"archetype":${at}`);
  assert.throws(() => spec.readRegionalIndex(text.replace(named!, none!)), /names no archetype/);
  return models.map((at) => header.archetypes[at]!);
};
/** A visitor starts at an authored view, else on a street into the first plaza, else nowhere. */
const startViews = (
  pack: ReturnType<typeof load>['pack'],
  authored: spec.RegionalScene['start'],
) => {
  const startOf = (world: string) => {
    const { draft } = wi.parseWorldIntent(world, 'a/world.ashfox');
    const { intent } = wi.resolveWorldIntent(draft!, [pack!.module]);
    const input = { intent: intent!, packs: [pack!, load(ground).pack!], objectOf: () => post };
    const planned = regional.planRegionalWorld(input);
    assert.ok(planned.ok, planned.ok ? '' : planned.error.message);
    const sources = { scope, read: access.read, gridOf };
    const { file } = delivery.resolveRegionalScene(input, planned.plan, sources);
    return { start: file.start, plan: planned.plan };
  };
  const stated = [
    [48, 30, 60],
    [0, 10, 0],
  ];
  assert.deepEqual([authored.position, authored.target], stated);
  const bare = WORLD.replace(/\n {2}preview gate[^}]*}/, '');
  assert.throws(() => startOf(bare), /No start view/);
  const square = bare.replace(
    '  path main',
    '  plaza square { in = core; size = (12b, 12b); }\n  path main',
  );
  const { start, plan } = startOf(square);
  const cellAt = ([x, , z]: readonly number[]) =>
    plan.zones[0]!.ground.find((cell) => cell.x === x! - 0.5 && cell.z === z! - 0.5)!;
  const [eye, middle] = [cellAt(start.position), cellAt(start.target)];
  assert.deepEqual([eye.surface, middle.surface], ['street', 'plaza']);
  assert.equal(start.position[1], eye.y / 2 + 1.6);
};
/** Reads end before the next step; a lower rank `z` is nearer, and the budget holds one child set. */
const residency = async (
  { header, tiles, tileBytes, ...given }: typeof vectors.residency,
  lost?: string,
) => {
  const keyed = new Map(tiles.map((tile) => [tile.key, tile]));
  const index = { header, tiles: keyed } as unknown as spec.RegionalIndex;
  const uploads: string[] = [];
  const gone: string[] = [];
  const host = {
    requestBytes: () => tileBytes,
    load: async (tile: spec.RegionalTileRecord) => {
      assert.notEqual(spec.regionalTileKey(tile.level, tile.x, tile.z), lost, 'lost tile');
      return tile;
    },
    residentBytes: () => tileBytes,
    mount: ({ level, x, z }: spec.RegionalTileRecord) =>
      uploads.push(spec.regionalTileKey(level, x, z)),
    show: () => undefined,
    release: (at: number) => void gone.push(uploads[at - 1]!),
  };
  const stream = createRegionalStream(index, host, given.budget);
  stream.retarget([given.eye[0]!, given.eye[1]!], given.reach);
  for (let frame = 0; frame < 20; frame += 1) {
    stream.step((tile) => tile.z);
    await new Promise((done) => setImmediate(done));
  }
  if (!lost) {
    // From afar the finest tiles are hidden: they give way to what is held, the farthest first.
    stream.retarget([5000, 0], given.reach);
    stream.step((tile) => tile.z);
    assert.ok(stream.hold(2 * tileBytes), 'hidden tiles keep room from what is held');
    assert.ok(!stream.hold(3 * tileBytes), 'shown tiles gave way');
    assert.deepEqual(gone, ['0/0/1', '0/1/1']);
  }
  stream.dispose();
  assert.equal(gone.length, uploads.length, 'dispose releases every tile it mounted');
  const late = createRegionalStream(index, host, given.budget);
  late.retarget([given.eye[0]!, given.eye[1]!], given.reach);
  late.step((tile) => tile.z);
  late.dispose();
  await new Promise((done) => setImmediate(done));
  assert.equal(uploads.length, gone.length, 'a load that ends after dispose is mounted');
  if (!lost) assert.deepEqual(uploads, given.uploads, 'tiles take memory in another order');
  else {
    // The other set of children gets the room that the set of the lost tile cannot use.
    const others = ['0/2/0', '0/3/0', '0/2/1', '0/3/1'].filter((key) => !uploads.includes(key));
    assert.deepEqual(others, [], `a lost tile keeps room from the others: ${uploads}`);
  }
};
/** A ray brick that no ray can enter is not sent; one open half row against a face keeps it. */
const buried = (): void => {
  const [pad, height] = [1, 48];
  const size = 8 + 2 * pad;
  // Matter up to the seventeenth block of three bricks of eight.
  const codes = new Uint16Array(size * size * height).map((_, at) => Number(at % height < 34));
  const volume = { size, pad, y0: 0, height, codes } as Parameters<typeof buildRayPayload>[0];
  const cells = {
    flags: Uint8Array.of(0, CELL_FLAG.opaque),
    albedo: new Float32Array(3),
    emissive: new Float32Array(6),
    extent: new Float32Array(2),
  };
  const sent = () =>
    decodeVoxelRayPayload(
      buildRayPayload(
        volume,
        { tx: 0, tz: 0, columns: { side: 8 } } as Parameters<typeof buildRayPayload>[1],
        { blockMeters: 1, cells } as unknown as Parameters<typeof buildRayPayload>[2],
      ),
    ).bricks.map(({ by }) => by);
  assert.deepEqual(sent(), [2]);
  // The upper half of the block west of the face of the lowest brick.
  codes[(3 + pad) * size * height + 3 * 2 + 1] = 0;
  assert.deepEqual(sent(), [0, 2]);
};

/** Only a finest tile has banks: the water of a coarse one does not grow the damp ground. */
const banked = (): void => {
  const waterMeshes = new Set<THREE.Mesh>();
  const deps = { waterMeshes, adoptWaterConfig: () => undefined } as object;
  const header = {} as spec.RegionalHeader;
  const draw = createRegionalDraw(
    deps as Parameters<typeof createRegionalDraw>[0],
    header,
    new Map(),
  );
  for (const level of [0, 3]) {
    const water = new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2).translate(level * 64, 0, 0);
    const mesh = new THREE.Mesh(water);
    mesh.userData.ashfoxRole = 'water';
    const tile = { root: new THREE.Group().add(mesh), meshes: [mesh], tile: { level } };
    const data = { ...tile, placements: [], plants: [] } as object;
    draw.show(data as Parameters<typeof draw.show>[0], true);
  }
  const shore = createRegionalShore(1, [0, 1]);
  shore.sync(draw.banks);
  assert.deepEqual([waterMeshes.size, 1 / shore.map.bounds.z], [2, 32], 'coarse water is banked');
};
/** A hall with one chair in it, held against the budget of a real stream of the vector tiles. */
const furnishing = async ({ header, tiles, budget }: typeof vectors.residency) => {
  const file = (role: string, bytes: number) => ({ role, path: role, bytes, sha256: '' });
  const bounds = { min: [-1, 0, -1], max: [1, 2, 1] };
  const room = budget.residentBytes * 0.75;
  const chair = { archetype: 1, position: [1, 1, 0], rotation: 90 };
  const hall = { id: 'hall', pivot: [2, 0], bounds, files: [file('interior.glb', room - 5)] };
  const world = {
    blockMeters: 1,
    archetypes: [
      { ...hall, interior: { props: [chair] } },
      { id: 'chair', pivot: [1, 0], bounds, files: [file('exterior.glb', 5)] },
    ],
  } as unknown as spec.RegionalHeader;
  const index = { header, tiles: new Map(tiles.map((tile) => [tile.key, tile])) };
  const host = {
    requestBytes: () => 1,
    load: async (tile: spec.RegionalTileRecord) => tile,
    residentBytes: () => 10,
    mount: (tile: spec.RegionalTileRecord) => tile,
    show: () => undefined,
    release: () => undefined,
  };
  const run = async (lost?: number) => {
    const stream = createRegionalStream(index as unknown as spec.RegionalIndex, host, budget);
    const present = new Map<number, never>();
    const errors = new Map<number, string>();
    let spots: ReadonlyMap<number, readonly { elements: number[] }[]> = new Map();
    const interiors = createRegionalInteriors(world, {
      stream,
      draw: { furnish: (next) => (spots = next), forget: () => undefined },
      models: {
        models: present,
        errors,
        loadInside: async (key) =>
          void (key === lost ? errors.set(key, 'lost') : present.set(key, null as never)),
        drop: (key) => present.delete(key),
      },
    });
    const events: Parameters<typeof interiors.update>[2] = [];
    const placements = [{ id: 'h', archetype: 0, ...ANCHOR }];
    const ground = [{ tile: tiles[0] as unknown as spec.RegionalTileRecord, placements }];
    const eye = (x: number) => ({ x, y: 0, z: 0 }) as Parameters<typeof interiors.update>[1];
    const see = async (x: number) => {
      interiors.update(ground, eye(x), events);
      await interiors.loading();
      return [...spots.keys()].sort();
    };
    return { stream, see, events, spot: () => spots.get(1)![0]!.elements };
  };
  const { stream, see, events, spot } = await run();
  assert.deepEqual(await see(73.5), [], 'loads past 72 m');
  assert.deepEqual(await see(73), [-1, 1]);
  // Turned a quarter, a point a block toward +Z from the pivot of the chair stands toward +X.
  const [m0, m1, m2, , , , , , m8, m9, m10, , m12, m13, m14] = spot();
  const at = [m0! + m8! + m12!, m1! + m9! + m13!, m2! + m10! + m14!].map(Math.round);
  assert.deepEqual(at, [2, 1, 0]);
  assert.deepEqual(await see(89), [-1, 1], 'kept for 16 m more');
  assert.deepEqual(await see(90), []);
  await see(10);
  for (let frame = 0; frame < 20; frame += 1) {
    stream.step((tile) => tile.z);
    await new Promise((done) => setImmediate(done));
  }
  assert.ok(stream.stats().ready > 0, 'a tile waits for an interior');
  assert.deepEqual([await see(10), await see(10)], [[], []], 'tiles come first');
  assert.deepEqual(
    events.map((event) => event.type === 'failed' && event.reason),
    ['interior of h: the memory budget has no room for it'],
  );
  const broken = await run(1);
  assert.deepEqual(
    [await broken.see(10), await broken.see(10)],
    [
      [-1, 1],
      [-1, 1],
    ],
  );
  assert.equal(broken.events.length, 1, 'a failed file is told once');
};
const ANCHOR = { x: 0, y: 0, z: 0, turn: 0 } as const;

const run = async (): Promise<void> => {
  await ready();
  const { selection, movement } = vectors;
  const tiles = new Map(selection.tiles.map((tile) => [tile.key, tile]));
  const index = { header: selection.header as unknown as spec.RegionalHeader, tiles };
  for (const { eye, reach, shown, name } of selection.cases) {
    assert.deepEqual(spec.selectRegionalTiles(index, [eye[0]!, eye[1]!], reach), shown, name);
  }
  // One opaque texel in two quads of a cut-out: a plain average would cut both away.
  const leaf = new Uint8Array(64);
  [leaf[3], leaf[11]] = [255, 200];
  const image = { slot: 'base' as const, width: 4, height: 4, layers: [leaf], cutoffs: [0.5] };
  const passing = delivery
    .layerMips(image, 0)
    .map(({ data }) => data.filter((alpha, i) => i % 4 === 3 && alpha >= 128).length);
  assert.deepEqual(passing, [2, 1, 0], 'cut-out coverage');
  // A block of light reaches as far in half block rows as in whole blocks.
  const flood = (rows: number) => {
    const source = Array.from({ length: rows }, (_, row) => 84 * rows + row);
    return [...propagateBlockLight([9, 20 * rows, 1], new Uint8Array(180 * rows), source, 1, rows)];
  };
  assert.deepEqual(
    flood(2),
    flood(1).flatMap((level) => [level, level]),
    'reach in half rows',
  );
  for (const step of [...movement.ways, ...movement.poses]) {
    assert.deepEqual(answerRegionalCase(movement.actor, step), step.expect, step.name);
  }
  const { rule, cases } = vectors.sound;
  for (const { name, heard, plays } of cases) {
    assert.equal(spec.regionalSoundHolds(rule as spec.RegionalSoundRule, heard), plays, name);
  }
  await residency(vectors.residency);
  await residency(vectors.residency, '0/0/0');
  await furnishing(vectors.residency);
  banked();
  buried();
  const { pack, input, plan, scene, world } = deliveryWorld();
  // One module may hold records beside forwarded exports.
  assert.equal(createRecordScope(['a/kit.ashfox'], () => KIT).records.all('surface').length, 1);
  // A stated water setting overrides the preset of the body; an unstated one leaves it.
  const clear = { ...input, water: { clarity: 0.2, flowSpeed: 2 } };
  const resolved = delivery.resolveRegionalScene(clear, plan, { scope, read: access.read, gridOf });
  const [[preset], [set]] = [scene.file.water, resolved.file.water];
  assert.deepEqual(
    [set!.clarity, set!.flowSpeedMps, set!.waveClock, set!.foamStrength],
    [0.2, preset!.flowSpeedMps * 2, 2, preset!.foamStrength],
  );
  const calm = { ...input, water: { flowSpeed: 0 } };
  const [still] = delivery.resolveRegionalScene(calm, plan, { scope, read: access.read, gridOf })
    .file.water;
  assert.deepEqual([still!.flowSpeedMps, still!.waveClock, preset!.waveClock], [0, 0, undefined]);
  startViews(pack, scene.file.start);
  const refusal = (edit: object, fogDensity = 0) => {
    const atmosphere = { ...scene.file.atmosphere, fogDensity };
    const seen = { ...scene, file: { ...scene.file, atmosphere } };
    const asked = { ...input, intent: { ...input.intent, ...edit } };
    return delivery.coverageRefusal(asked, plan, seen)?.message;
  };
  assert.equal(refusal({}), undefined, 'a covered clear world is refused');
  assert.match(refusal({ eye_above: undefined })!, /has no haze and declares no coverage/);
  assert.match(refusal({ eye_above: undefined }, 1e-4)!, /haze never hides the ground/);
  // The reader states a length in millimetres.
  assert.match(refusal({ eye_above: 4000 })!, /Preview "gate" stands .* over eye_above = 4m/);
  const root = mkdtempSync(join(tmpdir(), 'ashfox-regional-'));
  try {
    const first = await publishRegional(root, delivery.writeRegional(world));
    const wet = check(first.directory, plan);
    // The roots of the ring are too coarse to keep a roof: the extent tops out with the finest tiles.
    const { extent } = regionalFacts((path) => readFileSync(join(root, path)));
    const index = readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8');
    const { header, tiles: kept } = spec.readRegionalIndex(index);
    const rootTick = Math.max(
      ...header.roots.map(
        ([x, z]) => kept.get(spec.regionalTileKey(header.rootLevel, x, z))!.maxTick,
      ),
    );
    assert.ok(extent.max[1] > rootTick * 0.5 * header.blockMeters, 'the roots set the top');
    const [terrain, far] = [normalizeTerrain(plan.terrain), 4096];
    const sample = exteriorSampler(terrain, plan.summary, 2 * far);
    const at = (n: number, g = sample(far, far, Math.ceil(2 ** n / 2), 0, 2 ** n)) =>
      g.heights.filter((_, i) => !g.waterKind[i]);
    const own = (_: number, i: number) =>
      sampleBaseTicks(far + (i % 64), far + (i >> 6), plan.summary.seed, terrain, []);
    assert.deepEqual(at(0), at(0).map(own), 'the finest ring ground lost an octave');
    const relief = [6, 7].map((n) => new Set(at(n)).size > 1);
    assert.deepEqual(relief, [true, false], 'octaves of a coarse ring tile');
    for (const { files: own, lights } of insides(first.directory))
      assert.deepEqual([own.map(({ role }) => role), lights], [['exterior.glb'], undefined]);
    // A model that the world places anyway is not stored a second time for the hall.
    const archetypeOf = async (id: string) => (id === 'kit.post' ? cube(1) : { structure: built });
    const near = deliveryWorld(NEAR).world;
    const placed = delivery.writeRegional({ ...near, archetypeOf });
    const shared = await publishRegional(mkdtempSync(join(root, 'shared-')), placed);
    const reused = insides(shared.directory).some(({ id }) => id === 'kit.post');
    assert.ok(reused, 'the placed model is stored twice');
    await readBack(root);
    await hosted(root);
    // Another order of the bodies gives other indices and the same water.
    const reordered = { ...plan, waterKinds: [...plan.waterKinds].reverse() };
    const tools = { scope, read: access.read, gridOf };
    const other = delivery.resolveRegionalScene(input, reordered, tools);
    assert.notDeepEqual(other.file.water, scene.file.water);
    const outputs = delivery.writeRegional({ ...world, plan: reordered, scene: other });
    const swapped = await publishRegional(mkdtempSync(join(root, 'bodies-')), outputs);
    assert.deepEqual(check(swapped.directory, reordered), wet);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
