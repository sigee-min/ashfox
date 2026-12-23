import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentOf, publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { buildRegionalWorld } from '../../../asset-build/src/node/regionalBuild';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { answerRegionalCase } from '../../../library/sdk/spec/regionalMovement';
import vectors from '../../../library/sdk/spec/regionalVectors.json';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import * as regional from '../../src/compiler/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import * as wi from '../../src/project/world/intent';
import { decodePrimitive, glbDecoderReady, parseGlb } from '../support/glb';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';

const files = new Map<string, { path: string; source: string }>();
const put = (path: string, source: string) => files.set(path, { path, source });
for (const [name, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(name), source);
const kiln = require.resolve('../../../../docs/showcase/assets/structures/kiln_hall.ashfox');
const cellar = `floor vault { at = -3b; height = 3b;
  room pit { from = (2b, 2b); size = (13b, 9b); kind = storage; } } floor ground {`;
const hall = readFileSync(kiln, 'utf8').replace('"../module/', '"./');
put('a/kiln.ashfox', hall.replace('floor ground {', cellar));
put('a/quay/quay.ashfox', readFileSync(join(kiln, '../../module/quay/quay.ashfox'), 'utf8'));
put('a/post.ashfox', 'ashfox 1 model post {}');
const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain coast { base = 7m; relief = 10m; sea = 4m; top = ground.GrassTopSurface;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export structure hall = "./kiln.ashfox"; export prop post = "./post.ashfox"; }`;
const WORLD = `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 1m;
  terrain ground { preset = k.coast; size = (192m, 192m); }
  zone core { on = ground; scale = medium; density = 0.6; }
  path main { in = core; rank = local; }
  place homes { in = core; use = k.hall; count = 4; front = main; }
  populate lamps { along = main; use = k.post; spacing = 10b; } }`;
const compiled = (path: string) =>
  compileDirectoryStructure(files, path, evaluateStructureQuality, []).structure;
const solveStructure = (path: string) => compiled(path).grid;
const access = { read: (path: string) => files.get(path)?.source, solveStructure };
const ground = virtualLibraryLogicalPath('std/world/surface/terrain');
const load = (path: string, text = files.get(path)!.source) => wi.readWorldPack(text, path, access);
/** A lamp post of two cells, one voxel file beside the hall. */
const { states } = solveStructure('a/kiln.ashfox');
const lamp = states.findIndex((state) => state?.descriptor.light);
const voxels = new Uint16Array([lamp, lamp]);
const cells = { size: [1, 2, 1], originY: 0, voxels, states, rooms: [], customTags: [] };
const post = cells as unknown as ReturnType<typeof solveStructure>;
const scope = createRecordScope(files.keys(), access.read);
const skin = { records: scope.records, bridge: 'oak_planks', foliage: 'leaves', lamp: 'glowstone' };
const built = delivery.structureArchetype(compiled('a/kiln.ashfox'));
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
/** Publication does not read texture bytes, so none are encoded. */
const encode = async ({ layers }: delivery.RegionalImage) => layers[0]!.slice(0, 8);
const kinds = { encode, archetypeOf: async () => ({ structure: built }) };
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
/** Each planned thing is delivered once; borders are closed once and split at the neighbour. */
const check = (directory: string, plan: regional.RegionalPlan): void => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header, tiles } = spec.readRegionalIndex(text);
  const delivered: string[] = [];
  /** Each cell of a finest border plane: for each tile that walls it, whether it holds it back. */
  const cells = new Map<string, boolean[]>();
  for (const [key, tile] of tiles) {
    const pack = readFileSync(join(directory, tile.pack.path));
    const cut = (name: string) =>
      pack.subarray(tile.sections[name]!.offset).subarray(0, tile.sections[name]!.length);
    if (tile.sections.placements) {
      const placed = JSON.parse(cut('placements').toString()) as spec.RegionalPlacement[];
      delivered.push(...placed.map(({ id }) => id));
    }
    const { doc, bin } = parseGlb(cut('mesh'));
    const { positions, indices } = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
    // Six indices to a face of the voxel grid, in the order the index list holds them.
    const faces = Array.from({ length: indices.length / 6 }, (_, i) => {
      const corners = [...indices.subarray(i * 6, i * 6 + 6)];
      return [0, 1, 2].map((axis) => corners.map((at) => positions[at * 3 + axis]!));
    });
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
  const planned = [...regional.iterateRegionalTiles(plan)].flatMap((tile) =>
    [...tile.structures, ...tile.objects].map(({ id }) => id),
  );
  assert.deepEqual(delivered.sort(), planned.sort(), 'delivered ids');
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
  const { minTx, minTz, maxTx, maxTz } = header.bounds;
  const hemmed = [...tiles.values()].filter((t) => !t.level && t.neighbours === 255);
  const within = hemmed.filter((t) => t.x >= minTx && t.x < maxTx && t.z >= minTz && t.z < maxTz);
  assert.equal(within.length, (maxTx - minTx) * (maxTz - minTz), 'the bounds meet a parent');
  const reach = (2 ** header.rootLevel - maxTx) * header.tileBlocks * header.blockMeters;
  assert.ok(reach >= 7333, 'the edge stands too near');
};
const lose = (start: string) => (o: spec.RegionalOutput) =>
  o.kind === 'index' && Buffer.from(o.bytes).toString().startsWith(start) ? [] : [o];
const truncate = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path === 'tiles/0_0_0.pack' ? [{ ...o, bytes: o.bytes.subarray(1) }] : [o];
type Fault = Partial<{ change: typeof truncate; diesAfter: number; cancelAfter: number }>;
const CASES: readonly (readonly [string, RegExp, Fault])[] = [
  ['a missing child', /0\/0\/0 is missing/, { change: lose('{"level":0,"x":0,"z":0') }],
  ['a truncated file', /bytes/, { change: truncate }],
  ['a killed worker', /worker died/, { diesAfter: 3 }],
  ['a cancel', /abort/i, { cancelAfter: 8 }],
];

/** Four workers whose results arrive out of order; they die after `jobs`. */
const poolOf = (jobs: number) => (context: delivery.RegionalContext) => {
  let taken = 0;
  const run = async (job: delivery.RegionalJob) => {
    const turn = (taken += 1);
    await new Promise((done) => setTimeout(done, (7 * turn) % 5));
    assert.ok(turn <= jobs, 'worker died');
    return delivery.runRegionalJob(structuredClone(job), context);
  };
  return { size: 4, run, close: async () => undefined };
};
// Its lamp is too plain to ship alone: it is only placed, then also declared as an entry.
const workspace = async (root: string) => {
  const std = '../../../library/std/asset/prop/village_lantern.ashfox';
  mkdirSync(join(root, 'a'));
  const write = (name: string, text: string | Buffer) => writeFileSync(join(root, name), text);
  write('a/lamp.ashfox', readFileSync(require.resolve(std)));
  write(
    'a/kit.ashfox',
    `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
    export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; }
    export prop lamp = "./lamp.ashfox"; export prop tree = "std/asset/tree/orchard_tree"; }`,
  );
  const world = (seed: number) =>
    write(
      'a/w.ashfox',
      `ashfox 1 world w { import "./kit.ashfox" as k; seed = ${seed}; block = 1m;
      terrain ground { preset = k.land; size = (128m, 128m); }
      zone core { on = ground; scale = small; density = 0.3; }
      populate lamps { in = core; use = k.lamp; count = 3; }
      populate trees { in = core; use = k.tree; count = 3; } }`,
    );
  const declare = (delivered: boolean) => {
    const own = { name: 'village_lantern', path: 'lamp.ashfox' };
    const modules = ['kit', ...(delivered ? [] : ['lamp'])].map((name) => ({
      subpath: `./${name}`,
      path: `${name}.ashfox`,
    }));
    const entries = [{ name: 'w', path: 'w.ashfox' }, ...(delivered ? [own] : [])];
    const manifest = { format: 'ashfox-package', version: 1, dependencies: [], entries, modules };
    const packages = [{ name: 'p', root: 'a', manifest }];
    const head = { format: 'ashfox-workspace', version: 1, name: 'p', packages, exports: [] };
    const rest = { include: ['a/*.ashfox'], ignore: [], build: { directory: 'dist' } };
    write('.ashfoxworkspace', JSON.stringify({ ...head, ...rest }));
  };
  const build = (signal?: AbortSignal) =>
    buildRegionalWorld(readSnapshot(join(root, 'a/w.ashfox')), 'test', signal);
  world(1);
  declare(false);
  const first = await build();
  const read = (path: string) => readFileSync(join(first.directory, path));
  const { header } = spec.readRegionalIndex(read(spec.REGIONAL_INDEX_FILE).toString());
  for (const array of Object.values(header.arrays))
    for (const { path } of [array.base, array.mr, array.normal])
      spec.checkRegionalArrayFile(read(path), array, path);
  for (const { id, files: own } of header.archetypes) {
    const { doc } = parseGlb(read(own[0]!.path));
    assert.ok(!('images' in doc) && !('textures' in doc), `${id} holds an image`);
  }
  assert.ok(header.arrays.archetype && header.archetypes.some((a) => a.maps?.length), 'maps');
  const { generation, written, linked } = await build();
  assert.deepEqual([generation, written, linked], [first.generation, 0, 0], 'kept');
  const output = join(root, 'dist/worlds/w');
  const unmoved = (name: string) => {
    assert.equal(currentOf(output), first.generation, `${name} moved the current generation`);
    assert.ok(!readdirSync(output).some((f) => f.startsWith('.staging-')), `${name} left staging`);
  };
  declare(true);
  await assert.rejects(build(), { code: 'quality.gate' });
  unmoved('a refused entry');
  declare(false);
  world(2);
  const cancel = new AbortController();
  setImmediate(() => cancel.abort());
  await assert.rejects(build(cancel.signal), { code: 'build.cancelled' });
  unmoved('a cancelled build');
};

const run = async (): Promise<void> => {
  await Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
  const { header, tiles, cases } = vectors.selection;
  const keyed = new Map(tiles.map((tile) => [tile.key, tile]));
  const index = { header: header as unknown as spec.RegionalHeader, tiles: keyed };
  for (const { eye, reach, shown, name } of cases) {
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
  for (const step of [...vectors.movement.ways, ...vectors.movement.poses]) {
    assert.deepEqual(answerRegionalCase(vectors.movement.actor, step), step.expect, step.name);
  }
  const pack = load('a/kit.ashfox', KIT).pack!;
  const { draft } = wi.parseWorldIntent(WORLD, 'a/world.ashfox');
  const { intent } = wi.resolveWorldIntent(draft!, [pack.module]);
  const input = { intent: intent!, packs: [pack, load(ground).pack!], objectOf: () => post };
  const planned = regional.planRegionalWorld(input);
  assert.ok(planned.ok, JSON.stringify(planned));
  const { plan } = planned;
  const gridOf = (file: string) => (file === 'a/post.ashfox' ? post : solveStructure(file));
  const scene = delivery.resolveRegionalScene(input, plan, { scope, read: access.read, gridOf });
  const world = { input, plan, surfaces: skin, scene, revision: 'test', ...kinds };
  const root = mkdtempSync(join(tmpdir(), 'ashfox-regional-'));
  try {
    const first = await publishRegional(root, delivery.writeRegional(world));
    for (const [name, refused, { change, diesAfter, cancelAfter }] of CASES) {
      const cancel = new AbortController();
      async function* outputs() {
        const pool = diesAfter === undefined ? undefined : poolOf(diesAfter);
        const fault = { ...world, poolOf: pool, signal: cancel.signal };
        let count = 0;
        for await (const output of delivery.writeRegional(fault)) {
          if ((count += 1) === cancelAfter) cancel.abort();
          yield* change ? change(output) : [output];
        }
      }
      await assert.rejects(publishRegional(root, outputs(), cancel.signal), refused, name);
      const current = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8'));
      assert.equal(current.generation, first.generation, `${name} moved the current generation`);
    }
    const files = [{ role: 'exterior.glb', bytes: unread }];
    const text = delivery.writeRegional({ ...world, archetypeOf: async () => ({ files }) });
    await assert.rejects(publishRegional(root, text), /"kit\.hall" has no exterior\.glb model/);
    check(first.directory, plan);
    const fourWorkers = delivery.writeRegional({ ...world, poolOf: poolOf(Infinity) });
    const again = await publishRegional(root, fourWorkers);
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
    await workspace(mkdtempSync(join(root, 'workspace-')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
