import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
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
const solveStructure = (path: string) =>
  compileDirectoryStructure(files, path, evaluateStructureQuality, []).structure.grid;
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
const modelled = (bytes: Uint8Array) => async () => [{ role: 'exterior.glb', bytes }];
const archetypeOf = modelled(encodeGlbContainer({}, new Uint8Array(0)));
const sheets = { texturesOf: async <T>(made: T) => made, archetypeOf };
/** Each planned thing is delivered once, and tiles wall their border columns to the floor. */
const check = (directory: string, plan: regional.RegionalPlan): void => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header, tiles } = spec.readRegionalIndex(text);
  const floor = (header.floorTick * header.blockMeters) / 2;
  const holds = (face: number[][], axis: number, p: number) =>
    Math.min(...face[axis]!) <= p && Math.max(...face[axis]!) >= p;
  const delivered: string[] = [];
  for (const tile of tiles.values()) {
    const pack = readFileSync(join(directory, tile.pack.path));
    const cut = (name: string) =>
      pack.subarray(tile.sections[name]!.offset).subarray(0, tile.sections[name]!.length);
    if (tile.sections.placements) {
      const placed = JSON.parse(cut('placements').toString()) as spec.RegionalPlacement[];
      delivered.push(...placed.map(({ id }) => id));
    }
    const { doc, bin } = parseGlb(cut('mesh'));
    const { positions, indices } = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
    const faces = Array.from({ length: indices.length / 3 }, (_, i) => {
      const corners = [...indices.subarray(i * 3, i * 3 + 3)];
      return [0, 1, 2].map((axis) => corners.map((at) => positions[at * 3 + axis]!));
    });
    const span = header.tileBlocks * 2 ** tile.level * header.blockMeters;
    const step = span / header.tileBlocks;
    for (const [axis, end] of [0, 2].flatMap((a) => [[a, 0] as const, [a, 1] as const])) {
      const along = 2 - axis;
      const low = [tile.x * span, 0, tile.z * span];
      const plane = low[axis]! + end * span;
      const walls = faces.filter((f) => f[axis]!.every((v) => Math.abs(v - plane) < step / 8));
      const beside = faces.filter((f) => holds(f, axis, plane + (end ? -step : step) / 2));
      for (let column = 0; column < header.tileBlocks; column += 1) {
        const p = low[along]! + (column + 0.5) * step;
        if (!beside.some((face) => holds(face, along, p))) continue;
        const shut = walls.some((w) => holds(w, along, p) && holds(w, 1, floor + 0.1));
        assert.ok(shut, `open border of ${tile.level}/${tile.x}/${tile.z} at ${p}`);
      }
    }
  }
  const planned = [...regional.iterateRegionalTiles(plan)].flatMap((tile) =>
    [...tile.structures, ...tile.objects].map(({ id }) => id),
  );
  assert.deepEqual(delivered.sort(), planned.sort(), 'delivered ids');
  const lamps = header.archetypes.flatMap((a) => (a.lights ?? []).map((l) => `${a.id} ${l.when}`));
  const kinds = ['kit.hall interior', 'kit.hall night', 'kit.post night'];
  assert.deepEqual([...new Set(lamps)].sort(), kinds, 'lamps');
  const floored = [...tiles.values()].some((t) => t.sections.sub);
  assert.ok(header.rootLevel && floored, 'no parent or cellar floor');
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
const run = async (): Promise<void> => {
  await Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
  const { header, tiles, cases } = vectors.selection;
  const keyed = new Map(tiles.map((tile) => [tile.key, tile]));
  const index = { header: header as unknown as spec.RegionalHeader, tiles: keyed };
  for (const { eye, reach, shown, name } of cases) {
    assert.deepEqual(spec.selectRegionalTiles(index, [eye[0]!, eye[1]!], reach), shown, name);
  }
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
  const world = { input, plan, surfaces: skin, scene, revision: 'test', ...sheets };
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
    const text = delivery.writeRegional({ ...world, archetypeOf: modelled(new Uint8Array(20)) });
    await assert.rejects(publishRegional(root, text), /"kit\.hall" has no exterior\.glb model/);
    check(first.directory, plan);
    const fourWorkers = delivery.writeRegional({ ...world, poolOf: poolOf(Infinity) });
    const again = await publishRegional(root, fourWorkers);
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
