import assert from 'node:assert/strict';
import * as THREE from 'three';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { currentOf, publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { checkWorldFiles, verifyGeneration } from '../../../asset-build/src/bundle/regional/verify';
import { createWorldGate } from '../../../asset-build/src/bundle/regional/gate';
import { buildRegionalWorld } from '../../../asset-build/src/node/regionalBuild';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import { archivePack } from '../../../asset-build/src/packs/archive';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { ASUB_WIRE } from '../../../library/sdk/spec/worldWire';
import { answerRegionalCase } from '../../../library/sdk/spec/regionalMovement';
import vectors from '../../../library/sdk/spec/regionalVectors.json';
import { createRegionalInteriors } from '../../../library/sdk/three/core/regionalInteriors';
import { createRegionalDraw } from '../../../library/sdk/three/core/regionalDraw';
import { createRegionalShore } from '../../../library/sdk/three/core/regionalShore';
import type { WorldMetaView } from '../../../library/sdk/three/core/helpers';
import {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
} from '../../../library/sdk/three/adapters/v185';
import { bindKtx2Reader } from '../../../library/sdk/three/core/regionalTextures';
import { openRegionalSource } from '../../../library/sdk/three/core/regionalSource';
import { createRegionalTileReader } from '../../../library/sdk/three/core/regionalTile';
import { assembleRegionalZip } from '../../../library/sdk/three/core/regionalZip';
import { createRegionalStream } from '../../../library/sdk/three/core/regionalStream';
import { regionalFacts } from '../../src/export/regionalFacts';
import { buildStructureGlbBytes } from '../../src/export/targets/gltf/structure/structureGltf';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import * as regional from '../../src/compiler/world/regional';
import { exteriorSampler, normalizeTerrain } from '../../src/compiler/world/regions';
import { sampleBaseTicks } from '../../src/compiler/world/regions/catchment';
import { encodeGlbContainer, parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { checkRegionalGround } from '../../src/export/targets/gltf/world/regional/check';
import { exteriorOf } from '../../src/export/targets/gltf/world/regional/exterior';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { propagateBlockLight } from '../../src/lighting/voxelLight';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import * as wi from '../../src/project/world/intent';
import { decodePrimitive, glbDecoderReady, parseGlb, readAccessor } from '../support/glb';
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
put(
  'a/beacon.ashfox',
  `ashfox 1 structure beacon { import "std/structure/block/solids" as solids; size = (1b, 2b, 1b);
  palette { lamp = solids.block_sea_lantern; post = solids.block_oak_planks; }
  set { at = (0b, 0b, 0b); block = post; } set { at = (0b, 1b, 0b); block = lamp; } }`,
);
const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain coast { base = 7m; relief = 10m; sea = 4m; top = ground.GrassTopSurface;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export surface gravel { layer a { block = ground.GrassTopSurface; weight = 1; } }
  export design ink : surface_texture { size = 16px; seed = 7; ramp = [#602942, #d9855a];
    layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; }
  export design grit : surface { tiles = [grit]; texture = ink; flags = { natural = true; }; }
  export structure hall = "./kiln.ashfox"; export prop post = "./post.ashfox"; }`;
const WORLD = `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 1m;
  eye_above = 32m; travel = (192m, 192m); projection_scale = 107;
  terrain ground { preset = k.coast; size = (192m, 192m); }
  zone core { on = ground; scale = medium; density = 0.6; walk_width = 2; walk_surface = k.gravel; }
  path main { in = core; rank = local; }
  place homes { in = core; use = k.hall; count = 4; front = main; }
  populate lamps { along = main; use = k.post; spacing = 10b; }
  preview gate { at = (48m, 30m, 60m); target = (0m, 10m, 0m); } }`;
const compiled = (path: string) =>
  compileDirectoryStructure(files, path, evaluateStructureQuality, []);
const solveStructure = (path: string) => compiled(path).structure.grid;
const structureOf = (path: string) => {
  const { structure, modelSources } = compiled(path);
  return delivery.structureArchetype(structure, modelSources);
};
const access = { read: (path: string) => files.get(path)?.source, solveStructure };
const ground = virtualLibraryLogicalPath('std/world/surface/terrain');
const load = (path: string, text = files.get(path)!.source) => wi.readWorldPack(text, path, access);
/** A lamp post of two cells, one voxel file beside the hall. */
const { states } = solveStructure('a/kiln.ashfox');
const lamp = states.findIndex((state) => state?.descriptor.light);
const voxels = new Uint16Array([lamp, lamp]);
const cells = { size: [1, 2, 1], originY: 0, voxels, states, rooms: [], customTags: [] };
const post = cells as unknown as ReturnType<typeof solveStructure>;
const gridOf = (file: string) => (file === 'a/post.ashfox' ? post : solveStructure(file));
const scope = createRecordScope(files.keys(), access.read);
const skin = { records: scope.records, bridge: 'oak_planks', lamp: 'glowstone' };
const built = structureOf('a/kiln.ashfox');
// Every block is drawn, also one tagged for interiors such as the lantern on this post.
const { bounds: lit, interior: outdoors } = structureOf('a/beacon.ashfox');
assert.equal(lit.max[1] - lit.min[1], 2);
assert.ok(!outdoors, 'a lamp out of doors loads as an inside');
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
/** No test reads a texel: the KTX2 header of the image, which a loader checks. */
const encode = async ({ layers, width }: delivery.RegionalImage) => {
  const head = [0x58544bab, 0xbb303220, 0x0a1a0a0d, 0, 0, width, width, 0, layers.length, 1];
  const words = new Uint32Array([...head, Math.log2(width) + 1, 0]);
  return Buffer.concat([Buffer.from(words.buffer), layers[0]!.slice(0, 8)]);
};
/** A model of one cube of `side` blocks, as the GLB it ships. */
const cube = (side: number) => {
  const box = { min: [0, 0, 0], max: [side, side, side] };
  const accessors = [{ componentType: 5122, count: 8, type: 'VEC3', ...box }];
  const meshes = [{ primitives: [{ attributes: { POSITION: 0 } }] }];
  const scene = { scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes, accessors };
  const asset = { version: '2.0' };
  const quantized = { asset, extensionsUsed: ['KHR_mesh_quantization'], ...scene };
  const bytes = encodeGlbContainer(quantized, new Uint8Array(0));
  return { files: [{ role: 'exterior.glb', bytes }] };
};
/** The hearth of a hall is one model and the rest of its furniture another. */
const propOf = async (file: string) => cube(file.includes('fireplace') ? 2 : 1);
const kinds = { encode, propOf, archetypeOf: async () => ({ structure: built }) };
/** The materials of the faces of a GLB, with the quads of a backing. */
const facesOf = (glb: Uint8Array): string[] => {
  const { doc } = parseGlb(glb);
  return doc.meshes!.flatMap((mesh) =>
    mesh.primitives.map(({ material, indices }) => {
      const { name, alphaMode = 'OPAQUE', extras } = doc.materials![material!]!;
      const quads = name!.includes('backing') ? [doc.accessors![indices!]!.count / 6] : [];
      return [name, alphaMode, ...Object.keys(extras ?? {}), ...quads].join(' ');
    }),
  );
};
/**
 * Glass stands outside at every distance, once. While the inside is away a backing per window
 * room stands behind it: the runtime schedules the glow of a lamp, and a room without one is dark.
 */
const glazing = async (): Promise<void> => {
  const { structure, modelSources } = compiled('a/kiln.ashfox');
  const { openings } = structure.grid;
  // A window of a second room, which has no lamp.
  const store = { ...openings.find(({ kind }) => kind === 'window')!, room: 'store' };
  const grid = { ...structure.grid, openings: [...openings, store] };
  const hall = delivery.structureArchetype({ ...structure, grid }, modelSources);
  const layers = hall.tiles.map((_, at) => at);
  assert.deepEqual(facesOf(await hall.glb(layers)), [
    'kiln_hall_pane BLEND',
    'kiln_hall_opaque OPAQUE ashfoxArray',
    'kiln_hall_backing_gallery OPAQUE ashfoxWindowGlow 3',
    'kiln_hall_backing_store OPAQUE 1',
  ]);
  assert.deepEqual(facesOf(await hall.interior!(layers)), [
    'kiln_hall_interior_opaque OPAQUE ashfoxArray',
  ]);
  // Placed, a window pane carries no shade of the room it was made in.
  const { doc, bin } = parseGlb(await hall.glb(layers));
  const node = doc.nodes.find(({ mesh }) => mesh !== undefined)!;
  const { primitives } = doc.meshes![node.mesh!]!;
  const at = primitives.findIndex((p) => doc.materials![p.material!]!.name === 'kiln_hall_pane');
  const { positions } = decodePrimitive(doc, bin, node, at);
  const colors = readAccessor(doc, bin, primitives[at]!.attributes.COLOR_0!);
  const [w, , d] = structure.grid.size;
  const shades = structure.grid
    .interiors!.flatMap((room) => room.window_panes)
    .flatMap(({ box: { from_16, to_16 } }) => {
      const within = (value: number, axis: number, half: number) =>
        value > from_16[axis]! / 16 - half - 0.01 && value < to_16[axis]! / 16 - half + 0.01;
      return Array.from({ length: positions.length / 3 }, (_, vertex) => vertex)
        .filter(
          (v) => within(positions[v * 3]!, 0, w / 2) && within(positions[v * 3 + 2]!, 2, d / 2),
        )
        .map((v) => String(colors.subarray(v * 4, v * 4 + 3)));
    });
  assert.deepEqual([...new Set(shades)], ['1,1,1'], 'a shaded pane');
  // Delivered alone, its pane joins no atlas and draws no map.
  const alone = parseGlb(buildStructureGlbBytes(structure)).doc.materials!;
  const panes = alone.filter(({ alphaMode }) => alphaMode === 'BLEND');
  assert.ok(panes.length > 0, 'no pane');
  assert.ok(
    panes.every((pane) => !pane.pbrMetallicRoughness?.baseColorTexture),
    'a mapped pane',
  );
};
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
    for (const { attributes, material, indices: order } of water) {
      assert.equal(doc.materials![material!]!.extras!.ashfoxWater!.bodyIndex, undefined);
      const uv1 = readAccessor(doc, bin, attributes.TEXCOORD_1!);
      const named = [...readAccessor(doc, bin, order!)].map((vertex) =>
        Math.floor(uv1[vertex * 2 + 1]! * spec.REGIONAL_WATER_BODY_SCALE + 0.5),
      );
      assert.ok(
        named.every((body, i) => body === named[i - (i % 3)]),
        `${key}: a face of two bodies`,
      );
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
    let standing: readonly string[] = [];
    const interiors = createRegionalInteriors(world, {
      stream,
      draw: {
        furnish: (next, rooms) => ((spots = next), (standing = [...rooms])),
        forget: () => undefined,
      },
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
    const standingNow = () => standing;
    return { stream, see, events, standingNow, spot: () => spots.get(1)![0]!.elements };
  };
  const { stream, see, events, standingNow, spot } = await run();
  assert.deepEqual(await see(73.5), [], 'loads past 72 m');
  assert.deepEqual(await see(73), [-1, 1]);
  assert.deepEqual(standingNow(), ['h'], 'its windows lose their backing');
  // Turned a quarter, a point a block toward +Z from the pivot of the chair stands toward +X.
  const [m0, m1, m2, , , , , , m8, m9, m10, , m12, m13, m14] = spot();
  const at = [m0! + m8! + m12!, m1! + m9! + m13!, m2! + m10! + m14!].map(Math.round);
  assert.deepEqual(at, [2, 1, 0]);
  assert.deepEqual(await see(89), [-1, 1], 'kept for 16 m more');
  assert.deepEqual(await see(90), []);
  assert.deepEqual(standingNow(), [], 'and have it again');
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
  assert.deepEqual(broken.standingNow(), ['h'], 'a lost chair leaves the room standing');
  const shut = await run(-1);
  await shut.see(10);
  await shut.see(10);
  assert.deepEqual(shut.standingNow(), [], 'an interior that fails keeps its backing');
};
const ANCHOR = { x: 0, y: 0, z: 0, turn: 0 } as const;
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
      eye_above = 32m; travel = (128m, 128m); projection_scale = 107;
      terrain ground { preset = k.land; size = (128m, 128m); }
      zone core { on = ground; scale = small; density = 0.3; }
      populate lamps { in = core; use = k.lamp; count = 3; }
      populate trees { in = core; use = k.tree; count = 3; }
      preview gate { at = (40m, 30m, 40m); target = (0m, 8m, 0m); } }`,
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
  const { header, tiles } = spec.readRegionalIndex(read(spec.REGIONAL_INDEX_FILE).toString());
  for (const array of Object.values(header.arrays))
    for (const { path } of [array.base, array.mr, array.normal])
      spec.checkRegionalArrayFile(read(path), array, path);
  assert.equal(header.arrays.archetype?.uvScale, 65535 / 256, 'a UV step is 1/256 of a tile');
  for (const { id, maps, files: own } of header.archetypes) {
    const { doc } = parseGlb(read(own[0]!.path));
    assert.ok(!('images' in doc) && !('textures' in doc), `${id} holds an image`);
    for (const { attributes } of maps ? [] : doc.meshes!.flatMap((mesh) => mesh.primitives)) {
      const uv = doc.accessors![attributes.TEXCOORD_0!]!;
      assert.deepEqual([uv.componentType, uv.normalized], [5123, true], `${id} has float UVs`);
    }
  }
  assert.ok(header.arrays.archetype && header.archetypes.some((a) => a.maps?.length), 'maps');
  // Every placed tree is drawn by an archetype that still has its leaves.
  const kind = header.archetypes.findIndex(({ id }) => id === 'kit.tree');
  const standing = [...tiles.values()]
    .flatMap((tile) => (tile.level ? [] : placementsOf(first.directory, tile)))
    .filter((placed) => placed.archetype === kind);
  assert.equal(standing.length, 3, 'trees placed');
  const tree = parseGlb(read(header.archetypes[kind]!.files[0]!.path)).doc;
  const leaves = tree.materials!.findIndex(
    (m) => m.name === 'world_leaf_block' && m.alphaMode === 'MASK',
  );
  const leafy = tree.nodes.some(({ mesh }) =>
    tree.meshes[mesh ?? -1]?.primitives.some(
      (part) => part.material === leaves && tree.accessors[part.indices!]!.count > 0,
    ),
  );
  assert.ok(leaves >= 0 && leafy, 'a placed tree without leaves');
  const { generation, written, linked } = await build();
  assert.deepEqual([generation, written, linked], [first.generation, 0, 0], 'kept');
  const output = join(root, 'dist/worlds/w');
  const unmoved = (name: string) => {
    assert.equal(currentOf(output)?.generation, first.generation, `${name} moved the generation`);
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

/** A file over the cap lies in parts; tried below, at and above the size of the scene file. */
const inParts = async (world: delivery.RegionalWrite, whole: string, root: string) => {
  const kept = join(whole, 'generations', currentOf(whole)!.generation);
  const [size, indexSize] = ['scene.json', spec.REGIONAL_INDEX_FILE].map(
    (name) => statSync(join(kept, name)).size,
  ) as [number, number];
  const factsOf = (read: (path: string) => Uint8Array) => {
    const { generation, ...facts } = regionalFacts(read);
    assert.ok(generation);
    return facts;
  };
  const expected = factsOf((path) => readFileSync(join(whole, path)));
  for (const partBytes of [size + 1, size, size - 1]) {
    const out = mkdtempSync(join(root, 'parts-'));
    const outputs = delivery.writeRegional({ ...world, partBytes });
    const { directory } = await publishRegional(out, outputs, { partBytes });
    const cut = partBytes < size;
    assert.equal(existsSync(join(directory, 'scene.json')), !cut);
    assert.equal(Boolean(currentOf(out)!.indexParts), indexSize > partBytes);
    const names = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((name) =>
      statSync(join(out, name)).isFile(),
    );
    const files = names.map((path) => ({ path, bytes: readFileSync(join(out, path)) }));
    const zip = archivePack('world', 'world', true, files, 0).at(-1)!;
    const read = unzipSync(zip.bytes);
    checkWorldFiles(Object.keys(read), (path) => read[path]!);
    assert.deepEqual(
      factsOf((path) => read[path]!),
      expected,
    );
    if (!cut) continue;
    await hosted(out);
    // The ZIP of the SDK holds the directory as it lies.
    const fetchFn = (async (url: string) =>
      new Response(readFileSync(join(out, url)))) as typeof fetch;
    const packed = await assembleRegionalZip('current.json', { fetchFn, prefix: 'w' });
    const entries = unzipSync(new Uint8Array(await packed.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), names.map((name) => `w/${name}`).sort());
    assert.ok(names.every((name) => readFileSync(join(out, name)).equals(entries[`w/${name}`]!)));
    const [first, second] = ['000', '001'].map((at) => `scene.json.part-${at}.bin`);
    const parts = currentOf(out)!.indexParts;
    writeFileSync(join(directory, first!), 'x');
    const pointer = { generation: currentOf(out)!.generation, indexParts: parts };
    await assert.rejects(verifyGeneration(directory, pointer), /part-000\.bin does not match/);
    rmSync(join(directory, second!));
    const rest = Object.keys(read).filter((path) => !path.endsWith(second!));
    assert.throws(() => checkWorldFiles(rest, (path) => read[path]!), /part-001\.bin is missing/);
  }
};
/** The public loader over the published files; only the GPU and its texture reader are faked. */
const hosted = async (root: string): Promise<void> => {
  const held = new Set<THREE.Texture | THREE.BufferGeometry>();
  const hold = <T extends THREE.Texture | THREE.BufferGeometry>(thing: T): T => {
    thing.addEventListener('dispose', () => held.delete(thing));
    held.add(thing);
    return thing;
  };
  const texture = (): THREE.CompressedTexture => hold(new THREE.CompressedTexture([], 4, 4));
  bindKtx2Reader(() => ({ read: async () => texture(), dispose() {} }));
  const renderer = { initTexture() {}, properties: { get: () => ({}) } } as object;
  const scene = new THREE.Scene();
  const broken = new Set<string>();
  const load = (cancel?: AbortController) => {
    const fetchFn = (async (url: string) => {
      if (url.includes('tiles/')) cancel?.abort();
      // The first part of a file comes broken once.
      if (url.endsWith('.part-000.bin') && !broken.has(url)) {
        broken.add(url);
        return new Response('broken');
      }
      return new Response(readFileSync(join(root, url)));
    }) as typeof fetch;
    const runtime = createAshfoxRuntime({ scene, fetchFn });
    const options = { renderer: renderer as THREE.WebGLRenderer, enableAtmosphere: false };
    return runtime.loadWorld('current.json', { ...options, signal: cancel?.signal });
  };
  const world = await load();
  for (const tile of world.root.children.filter((child) => child.name.startsWith('tile_')))
    for (const mesh of tile.children) hold((mesh as THREE.Mesh).geometry);
  assert.ok(held.size > 3, 'nothing to release');
  const drawn = new THREE.Box3().setFromObject(world.root);
  const [x, z] = (['x', 'z'] as const).map((axis) => Math.max(-drawn.min[axis], drawn.max[axis]));
  const { far } = computeWorldFrustumPlanes(world.root);
  assert.ok(far >= Math.hypot(x!, z!), 'the far plane cuts off what is drawn');
  const { playableBounds, cameraSpawn } = world.root.userData.worldMeta as WorldMetaView;
  assert.deepEqual(cameraSpawn!.position, world.world.start.position, 'no start view in metres');
  const [west, , north] = playableBounds!.min;
  const out = world.findPath([west - 8, north - 8], [west - 24, north - 8]);
  assert.equal(out.status, 'no-path', 'a tile beyond the bounds answers a query');
  world.dispose();
  assert.equal(held.size, 0, 'a released tile or its world holds on');
  await assert.rejects(load(new AbortController()), { name: 'AbortError' });
  const left = [scene.children.length, scene.userData.__ashfoxBeforeRender.length, held.size];
  assert.deepEqual(left, [0, 0, 0], 'a cancelled load leaves something behind');
};

type Edit = (bytes: Buffer) => Uint8Array;
const inGlb = (edit: (gltf: any, ground: any) => void): Edit => {
  return (bytes) => {
    const { gltf, binChunk } = parseGlbContainer<any>(bytes)!;
    edit(gltf, gltf.meshes[0].primitives[0]);
    return encodeGlbContainer(gltf, binChunk!);
  };
};
const heights = (by: (at: number) => number): Edit => {
  return (bytes) => {
    const next = Buffer.from(bytes);
    for (let at = 0; at < next.length / 2; at += 1) {
      next.writeInt16LE(next.readInt16LE(at * 2) + by(at), at * 2);
    }
    return next;
  };
};
const named = (bytes: Uint8Array) => ({
  bytes: bytes.length,
  sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
});
/** One section of a tile, or a whole model file, changed and named again in the index. */
const tamper = (directory: string, path: string, section: string, edit: Edit): void => {
  const index = join(directory, spec.REGIONAL_INDEX_FILE);
  const lines = readFileSync(index, 'utf8').split('\n');
  const at = lines.findIndex((line) => line.includes(`"${path}"`));
  const record = JSON.parse(lines[at]!);
  let next = readFileSync(join(directory, path));
  if (record.sections) {
    let offset = 0;
    const parts = Object.entries<spec.RegionalRange>(record.sections).map(([name, range]) => {
      const old = next.subarray(range.offset, range.offset + range.length);
      const part = name === section ? edit(old) : old;
      const { bytes: length, sha256 } = named(part);
      record.sections[name] = { offset, length, sha256 };
      offset += length;
      return part;
    });
    next = Buffer.concat(parts);
    Object.assign(record.pack, named(next));
  } else {
    next = Buffer.from(edit(next));
    const files = record.archetypes.flatMap((a: spec.RegionalArchetype) => a.files);
    for (const file of files) if (file.path === path) Object.assign(file, named(next));
  }
  lines[at] = JSON.stringify(record);
  writeFileSync(join(directory, path), next);
  writeFileSync(index, lines.join('\n'));
};
/** Each hard limit of a finished world refuses bytes that pass it by. */
const limits = async (published: string, root: string): Promise<void> => {
  const read = readFileSync(join(published, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header } = spec.readRegionalIndex(read);
  const model = header.archetypes.find(({ id }) => id === 'kit.post')!.files[0]!.path;
  const tile = 'tiles/0_0_0.pack';
  const rows: readonly (readonly [RegExp, string, string, Edit])[] = [
    [
      /wall|level faces|without a top/,
      tile,
      'mesh',
      inGlb((g, p) => {
        g.accessors[p.indices].count -= 6;
      }),
    ],
    [
      /turned away/,
      tile,
      'mesh',
      inGlb((g, p) => (g.accessors[p.attributes.NORMAL].componentType += 1)),
    ],
    [/one ground and one water/, tile, 'mesh', inGlb((g, p) => g.meshes[0].primitives.push(p))],
    [
      /262144 vertices/,
      tile,
      'mesh',
      inGlb((g, p) => (g.accessors[p.attributes.POSITION].count = 262145)),
    ],
    [
      /float32/,
      tile,
      'mesh',
      inGlb((g, p) => (g.accessors[p.attributes.POSITION].componentType = 5126)),
    ],
    [/not quantized/, tile, 'mesh', inGlb((g) => (g.extensionsUsed = []))],
    [/not meshopt/, tile, 'mesh', inGlb((g) => (g.extensionsUsed = ['KHR_mesh_quantization']))],
    [/spike/, tile, 'height', heights((at) => (at === 0 ? 1000 : 0))],
    [/feet stand off/, tile, 'height', heights(() => 1)],
    [/over 2097152 bytes/, tile, 'nav', (b) => Buffer.concat([b, Buffer.alloc(2 ** 21)])],
    [/draws \d+ times/, model, '', inGlb((g, p) => (g.meshes[0].primitives = Array(17).fill(p)))],
  ];
  const changed = (path: string, section: string, edit: Edit): string => {
    const copy = mkdtempSync(join(root, 'limit-'));
    cpSync(published, copy, { recursive: true });
    tamper(copy, path, section, edit);
    return copy;
  };
  const nameOf = (directory: string) =>
    named(readFileSync(join(directory, spec.REGIONAL_INDEX_FILE))).sha256.slice('sha256:'.length);
  for (const [message, path, section, edit] of rows) {
    const copy = changed(path, section, edit);
    const refused = { code: 'quality.gate', message };
    await assert.rejects(
      verifyGeneration(copy, { generation: nameOf(copy) }),
      refused,
      `${message}`,
    );
  }
  // A tile and its line changed together pass every digest and every limit, but not the name.
  const unfit = changed(tile, 'nav', (bytes) => Buffer.alloc(bytes.length));
  await assert.rejects(
    verifyGeneration(unfit, { generation: nameOf(published) }),
    /not the one its generation names/,
  );
  await verifyGeneration(unfit, { generation: nameOf(unfit) });
};

/** Every name a world and its pack give, changed; strings keep their paths. */
/**
 * A ring tile beyond the border at level 9, the first where half a tile is more half blocks than
 * int16 holds: it passes the gate, and every column is drawn on ground the ring read for it.
 */
const wideTile = (plan: regional.RegionalPlan, context: delivery.RegionalContext): void => {
  const terrain = normalizeTerrain(plan.terrain);
  const [side, cell, bm] = [terrain.tileBlocks, 2 ** 9, terrain.blockMeters];
  const ring = exteriorOf(plan, context, 2 * side * cell);
  const { glb } = delivery.runRegionalJob(ring.jobOf(9, 1, 1), context);
  const header = { archetypes: [] } as unknown as spec.RegionalHeader;
  const tile = { pack: { path: 'wide' }, sections: { mesh: { offset: 0, length: glb.length } } };
  createWorldGate(header, () => glb)(tile as unknown as spec.RegionalTileRecord, glb, false);
  const closed = checkRegionalGround({ mesh: glb, side, cell });
  assert.ok('floor' in closed, JSON.stringify(closed));
  const { doc, bin } = parseGlb(glb);
  const { positions, indices } = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
  const tops = new Map<string, number>();
  for (let at = 0; at < indices.length; at += 6) {
    const face = [0, 1, 2].map((axis) =>
      [...indices.subarray(at, at + 6)].map((corner) => positions[corner * 3 + axis]!),
    );
    const [low, high] = [face.map((v) => Math.min(...v)), face.map((v) => Math.max(...v))];
    if (low[1] !== high[1]) continue;
    for (let x = low[0]! / bm; x < high[0]! / bm; x += cell) {
      for (let z = low[2]! / bm; z < high[2]! / bm; z += cell) {
        tops.set(`${x},${z}`, Math.max(tops.get(`${x},${z}`) ?? -Infinity, (low[1]! * 2) / bm));
      }
    }
  }
  assert.equal(tops.size, side * side, 'a column without its ground');
  const sea = terrain.seaLevelTicks;
  for (const [key, y] of tops) {
    const [u, v] = key.split(',').map(Number) as [number, number];
    // Four reads to a column, half a column apart, each in the middle of its step.
    const reads = [1, 3].flatMap((i) =>
      [1, 3].map((j) => {
        const [x, z] = [u + (i * cell) / 4, v + (j * cell) / 4];
        return sampleBaseTicks(x, z, plan.seed, terrain, [], cell);
      }),
    );
    const read = reads.some((b) => [b, Math.min(b, sea - 1), Math.max(b, sea)].includes(y));
    assert.ok(read, `other ground at ${key}: ${y} of ${reads}`);
  }
};

const renamed = (text: string): string => {
  const names =
    /"[^"]*"|\b(w|k|ground|core|main|homes|lamps|gate|coast|bay|gravel|a|ink|grit|hall|post)\b/g;
  return text.replace(names, (match, name) => (name ? `${name}_x` : match));
};
/** The things a tile lists as standing on it. */
const placementsOf = (directory: string, { pack, sections }: spec.RegionalTileRecord) => {
  const { offset, length } = sections.placements ?? { offset: 0, length: 0 };
  const listed = readFileSync(join(directory, pack.path)).subarray(offset, offset + length);
  return JSON.parse(listed.toString() || '[]') as spec.RegionalPlacement[];
};
/** What every tile draws, without the names its objects carry. */
const shapesOf = (directory: string) => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  return [...spec.readRegionalIndex(text).tiles.values()].map((tile) => {
    const placed = placementsOf(directory, tile).map(({ id, ...at }) => at);
    return [tile.pack.path, tile.sections.mesh?.sha256, tile.sections.height?.sha256, placed];
  });
};

const run = async (): Promise<void> => {
  await Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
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
  await glazing();
  banked();
  const pack = load('a/kit.ashfox', KIT).pack!;
  // One module may hold records beside forwarded exports.
  assert.equal(createRecordScope(['a/kit.ashfox'], () => KIT).records.all('surface').length, 1);
  const { draft } = wi.parseWorldIntent(WORLD, 'a/world.ashfox');
  const { intent } = wi.resolveWorldIntent(draft!, [pack.module]);
  const input = { intent: intent!, packs: [pack, load(ground).pack!], objectOf: () => post };
  const planned = regional.planRegionalWorld(input);
  assert.ok(planned.ok, JSON.stringify(planned));
  const { plan } = planned;
  const scene = delivery.resolveRegionalScene(input, plan, { scope, read: access.read, gridOf });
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
      await assert.rejects(
        publishRegional(root, outputs(), { signal: cancel.signal }),
        refused,
        name,
      );
      const current = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8'));
      assert.equal(current.generation, first.generation, `${name} moved the current generation`);
    }
    const files = [{ role: 'exterior.glb', bytes: unread }];
    const text = delivery.writeRegional({ ...world, archetypeOf: async () => ({ files }) });
    await assert.rejects(publishRegional(root, text), /"kit\.hall" has no exterior\.glb model/);
    check(first.directory, plan);
    await limits(first.directory, root);
    const mine = load('a/kit.ashfox', renamed(KIT)).pack!;
    const draftOf = wi.parseWorldIntent(renamed(WORLD), 'a/world.ashfox').draft!;
    const namedIntent = wi.resolveWorldIntent(draftOf, [mine.module]).intent!;
    const named = { ...input, intent: namedIntent, packs: [mine, load(ground).pack!] };
    const replanned = regional.planRegionalWorld(named);
    assert.ok(replanned.ok, JSON.stringify(replanned));
    const twin = await publishRegional(
      mkdtempSync(join(root, 'named-')),
      delivery.writeRegional({
        ...world,
        input: named,
        plan: replanned.plan,
        scene: delivery.resolveRegionalScene(named, replanned.plan, {
          scope,
          read: access.read,
          gridOf,
        }),
      }),
    );
    assert.notEqual(twin.generation, first.generation, 'nothing was renamed');
    assert.deepEqual(shapesOf(twin.directory), shapesOf(first.directory), 'a name shaped a tile');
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
    // The order in which a structure names its models does not reach the index.
    const turned = { structure: { ...built, props: [...built.props].reverse() } };
    const reversed = delivery.writeRegional({ ...world, archetypeOf: async () => turned });
    assert.equal((await publishRegional(root, reversed)).generation, first.generation);
    // A model that the world places anyway is not stored a second time for the hall.
    const archetypeOf = async (id: string) => (id === 'kit.post' ? cube(1) : { structure: built });
    const placed = delivery.writeRegional({ ...world, archetypeOf });
    const shared = await publishRegional(mkdtempSync(join(root, 'shared-')), placed);
    const reused = insides(shared.directory).some(({ id }) => id === 'kit.post');
    assert.ok(reused, 'the placed model is stored twice');
    await readBack(root);
    await hosted(root);
    await inParts(world, root, mkdtempSync(join(root, 'split-')));
    // Stated block settings reach the ground array, which the header names before any tile.
    const groundOf = async (blocks?: typeof DEFAULT_ASHFOX_SETTINGS.blocks) => {
      const outputs = delivery.writeRegional({ ...world, input: { ...input, blocks } });
      for await (const { kind, bytes } of outputs)
        if (kind === 'index') return JSON.parse(new TextDecoder().decode(bytes)).arrays.terrain;
    };
    const few = { ...DEFAULT_ASHFOX_SETTINGS.blocks, maxColors: 3 };
    assert.notEqual((await groundOf(few)).base.sha256, (await groundOf()).base.sha256);
    let context: delivery.RegionalContext | undefined;
    const counted = (given: delivery.RegionalContext) => poolOf(Infinity)((context = given));
    const fourWorkers = delivery.writeRegional({ ...world, poolOf: counted });
    const again = await publishRegional(root, fourWorkers);
    wideTile(plan, context!);
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
    // Another order of the bodies gives other indices and the same water.
    const reordered = { ...plan, waterKinds: [...plan.waterKinds].reverse() };
    const tools = { scope, read: access.read, gridOf };
    const other = delivery.resolveRegionalScene(input, reordered, tools);
    assert.notDeepEqual(other.file.water, scene.file.water);
    const outputs = delivery.writeRegional({ ...world, plan: reordered, scene: other });
    const swapped = await publishRegional(mkdtempSync(join(root, 'bodies-')), outputs);
    assert.deepEqual(check(swapped.directory, reordered), check(first.directory, plan));
    await workspace(mkdtempSync(join(root, 'workspace-')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
