import { testBridgeProfiles, testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { compileDirectoryWorkspace } from '../support/camera';
import { livestockEntries, livestockImports } from '../support/livestock';
import { testModelWorkspace, testPropWorkspace } from '../support/propbundle';
import { testTreePackage } from '../support/trees';
import { VILLAGE_TREE_IMPORTS } from '../support/world';
import { indexAuthoredCrossings, fitBridgeBends } from '../../src/compiler/world/bridgeColumns';
import type { ResolvedBridgePlan } from '../../src/compiler/world/bridgeSynth';
import type { WorldCompiledBridge, WorldProduct } from '../../src/compiler/world/contract';
import type { WorldKitStamp } from '../../src/compiler/world/contractCivil';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import {
  getLayerWorld,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
const styles = ['arch', 'timber', 'girder', 'ford'] as const;
import { WALLED_CITY_WORLD } from '../support/towns';
import { compileTestWorld, testWorldTrees } from '../support/world';
import { compileWithStdLook } from '../support/look';

/*
 * #376: forts and all four bridge styles stamp from imported `.ashfox` kit structures across
 * variable spans, ground their abutments and piers on the terrain, stamp identically in every
 * chunk that sees them (K >= 2), and fail closed when the kit is not imported.
 */

// Crossings through a deck and bends meeting one side have different ownership.
for (const sign of [-1, 1]) {
  const grid = { size: 64, chunkSize: 32, gridSize: 65 };
  const deck: ResolvedBridgePlan = {
    name: 'arch',
    onRoad: 'road',
    at: [0, 0],
    direction: [sign, 0],
    span: 16,
    width: 5,
    profile: testBridgeProfiles.authored('test.ashfox', 'arch'),
    auto: false,
  };
  const crossing: ResolvedBridgePlan = {
    ...deck,
    name: 'approach',
    direction: [0, sign],
    auto: true,
  };
  assert.equal(indexAuthoredCrossings(grid, [deck])(crossing), true);
  assert.equal(
    indexAuthoredCrossings(grid, [{ ...deck, direction: [0, sign] }])({
      ...crossing,
      direction: [sign, 0],
    }),
    true,
  );
  const bend: ResolvedBridgePlan = { ...crossing, at: [0, 8 * sign] };
  assert.equal(indexAuthoredCrossings(grid, [deck])(bend), false);
  const plans = [deck, bend];
  fitBridgeBends(grid, plans);
  assert.equal(plans[0], deck);
  assert.equal(plans[1]!.span, 12);
  assert.deepEqual(plans[1]!.at, [0, 9 * sign]);
}

const straitSource = (style: string, span: number): string => `ashfox 1
world strait_kits {
  terrain { size = 64u; chunk_size = 32u; sea_level = 0; ocean_floor = -12; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region west_shore { landform = continent; at = (-30, 0); radius = 20; elevation = 10; climate = temperate; blend = 4; }
  region east_shore { landform = continent; at = (30, 0); radius = 20; elevation = 10; climate = temperate; blend = 4; }
  road strait_road { from = (-24, 0); to = (24, 0); width = 4; max_slope = 0.5; surface = stone; }
  bridge strait_span { on = strait_road; at = (-3.2, 8.5); span = ${span}; width = 6; style = ${style}; }
}`;

const compileStrait = (style: string, span: number): WorldProduct =>
  compileTestWorld(parseWorldSource(straitSource(style, span), `strait_${style}_${span}.ashfox`));

const designOf = (stamp: WorldKitStamp): string => stamp.structure.split('.')[1] ?? '';

const PIER_DESIGNS = new Set(['abutment', 'pier_cap', 'pier_shaft']);

const assertBridgeKit = (b: WorldCompiledBridge, label: string): void => {
  const kit = b.kit ?? [];
  const deckY = b.deckY!;
  const designs = new Set(kit.map(designOf));
  for (const s of kit) {
    assert.ok(s.structure.startsWith(`bridge_${b.profile.kit}.`), `${label}: ${s.structure}`);
  }
  const deck = kit.filter((s) => designOf(s) === 'deck_slice');
  const span = Math.max(2, Math.round(b.span));
  assert.equal(deck.length, span * b.widthBlocks!, `${label}: one deck slice per span cell`);
  assert.ok(
    deck.every((s) => s.position[1] === deckY - 1),
    `${label}: flat deck`,
  );
  assert.equal(designs.has('railing'), b.profile.kit !== 'ford', `${label}: railings`);
  assert.equal(designs.has('arch_haunch'), b.profile.kit === 'arch', `${label}: arch haunches`);
  assert.ok(designs.has('abutment'), `${label}: bank abutments`);
};

// 1. Every style across variable spans stamps only its own kit slices, one deck slice per cell.
const deckCounts = new Map<string, number[]>();
for (const style of styles) {
  for (const span of [22, 27, 32]) {
    const prod = compileStrait(style, span);
    assert.equal(prod.bridges.length, 1, `${style}:${span} compiles one bridge`);
    const b = prod.bridges[0]!;
    assertBridgeKit(b, `${style}:${span}`);
    deckCounts.set(style, [...(deckCounts.get(style) ?? []), b.span]);
  }
}
for (const [style, spans] of deckCounts) {
  assert.ok(new Set(spans).size > 1, `${style} spans vary with the authored span`);
}

// 2. Slope grounding: every abutment/pier column reaches down into solid terrain.
const regionVolume = (prod: WorldProduct, ox: number, oz: number, minY: number, maxY: number) => {
  const n = prod.heightfield.chunkSize;
  const scratch = ensureChunkColumnScratch(null, n * n);
  fillChunkColumnScratch(prod, ox, oz, 1, n, scratch);
  const vol = buildChunkVoxelVolume(prod, scratch, ox, oz, n, 1, 1, { minY, maxY });
  stampWorldArchBlocks(vol, prod);
  return vol;
};

const chunkOrigin = (prod: WorldProduct, v: number): number => {
  const { chunkSize: n, size } = prod.heightfield;
  return -size / 2 + Math.floor((v + size / 2) / n) * n;
};

const pierColumns = (b: WorldCompiledBridge): Map<string, number> => {
  const lowest = new Map<string, number>();
  for (const s of b.kit ?? []) {
    if (!PIER_DESIGNS.has(designOf(s))) continue;
    const key = `${Math.floor(s.position[0])},${Math.floor(s.position[2])}`;
    lowest.set(key, Math.min(lowest.get(key) ?? Infinity, s.position[1]));
  }
  return lowest;
};

const arch = compileStrait('arch', 32);
const archBridge = arch.bridges[0]!;
const volumes = new Map<string, ChunkVoxelVolume>();
const volumeAt = (x: number, z: number): ChunkVoxelVolume => {
  const [ox, oz] = [chunkOrigin(arch, x), chunkOrigin(arch, z)];
  const key = `${ox},${oz}`;
  const hit = volumes.get(key);
  if (hit) return hit;
  const vol = regionVolume(arch, ox, oz, -24, archBridge.deckY! + 4);
  volumes.set(key, vol);
  return vol;
};
const columns = pierColumns(archBridge);
assert.ok(columns.size >= 4, 'arch bridge stamps abutment and pier columns');
for (const [key, lowY] of columns) {
  const [x, z] = key.split(',').map(Number) as [number, number];
  const vol = volumeAt(x, z);
  for (let y = lowY; y > vol.minY; y -= 1) {
    assert.ok(getLayerWorld(vol, x, y, z) >= 0, `pier column ${key} has no air gap at y=${y}`);
  }
}

// 3. K >= 2: the span crosses the x = 0 chunk border and both chunks stamp identical columns.
assert.ok(arch.heightfield.chunksPerAxis >= 2, 'strait world streams K >= 2 chunks per axis');
const deckXs = (archBridge.kit ?? []).map((s) => Math.floor(s.position[0]));
assert.ok(Math.min(...deckXs) < 0 && Math.max(...deckXs) >= 0, 'span straddles x = 0');
let compared = 0;
for (const s of archBridge.kit ?? []) {
  const [x, z] = [Math.floor(s.position[0]), Math.floor(s.position[2])];
  if (x !== -1 && x !== 0) continue;
  const west = volumeAt(-1, z);
  const east = volumeAt(0, z);
  const y = s.position[1];
  assert.equal(getLayerWorld(west, x, y, z), getLayerWorld(east, x, y, z), `seam ${x},${y},${z}`);
  compared += 1;
}
assert.ok(compared > 0, 'seam columns compared across the chunk border');
assert.deepEqual(
  JSON.stringify(compileStrait('arch', 32).bridges[0]!.kit),
  JSON.stringify(archBridge.kit),
  'bridge kit stamps are deterministic',
);

// 4. Fail closed: a bridge without its imported kit is a world.import diagnostic.
const bare = parseWorldSource(straitSource('girder', 27), 'strait_bare.ashfox');
assert.throws(
  () =>
    compileWithStdLook(bare, {
      structures: new Map(),
      trees: testWorldTrees(bare),
      file: 'b.ashfox',
    }),
  (err: unknown) =>
    err instanceof WorldInputError &&
    err.detail.code === 'world.import' &&
    err.message.includes('bridge_girder'),
);

// 5. Fort towers and gatehouses stamp their imported fort kits one per planned piece.
const walled = compileTestWorld(parseWorldSource(WALLED_CITY_WORLD, 'walled_city.ashfox'), {});
const forts = walled.settlements.flatMap((s) =>
  s.village?.fortification ? [s.village.fortification] : [],
);
assert.ok(forts.length > 0, 'walled city compiles a fortification');
for (const fort of forts) {
  const kit = fort.kit ?? [];
  const towers = kit.filter((s) => s.structure === 'fort_bastion_tower');
  const gates = kit.filter((s) => s.structure === 'fort_gatehouse');
  assert.equal(towers.length, fort.towers.length, 'one bastion tower stamp per tower');
  assert.equal(gates.length, fort.gatehouses.length, 'one gatehouse stamp per gatehouse');
  assert.equal(kit.length, towers.length + gates.length, 'fort kit stamps only fort structures');
}

import { placementViolations } from '../../src/compiler/world/placementFacts';
const bridgeIssues = (b: WorldCompiledBridge) =>
  placementViolations({ ...arch, bridges: [b] }).join(' ');
assert.match(
  bridgeIssues({ ...archBridge, deckEnds: [0, 999] }),
  /cell .*detached bridge endpoint/,
);
assert.match(bridgeIssues({ ...archBridge, kit: archBridge.kit!.slice(1) }), /detached kit stamp/);
const [first, ...rest] = archBridge.kit!;
const [sx, sy, sz] = first!.position;
assert.match(
  bridgeIssues({ ...archBridge, kit: [{ ...first!, position: [sx, sy + 1, sz] }, ...rest] }),
  /detached kit stamp/,
);
const missing = walled.civilBlocks!.find(
  (b) => b.kind === 'foundation' && b.ownerId?.includes('/fort/'),
);
assert.ok(missing);
assert.ok(
  placementViolations({
    ...walled,
    civilBlocks: walled.civilBlocks!.filter((b) => b !== missing),
  }).some((v) => v.includes('missing foundation')),
);
console.log('worldkits: fort and bridge kits stamp from .ashfox structures');

import { PlacementResolver } from '../../src/compiler/world/placement';
const flatColumns = (size = 16, chunkSize = 8, gridSize = 33) => ({
  size,
  chunkSize,
  gridSize,
  cellSize: size / (gridSize - 1),
  seaLevel: 0,
  heights: new Float32Array(gridSize ** 2).fill(5),
  waterLevel: new Float32Array(gridSize ** 2).fill(-10),
});

{
  // A high tower clears the gate, but its supports would pierce the lintel.
  const ref = { id: 'piece', size: [1, 2, 1] } as const;
  const piece = (alias: string, y: number) =>
    ({
      settlement: 'fort',
      structure: ref.id,
      alias,
      position: [0.5, y, 0.5],
      footprint: [1, 1],
      facingDeg: 0,
      padElevation: y,
      maxClearanceDelta: 0,
    }) as const;
  const gate = piece('gate', 5);
  const tower = piece('tower', 9);
  const columns = [{ x: 0, z: 0, height: 5 }];
  const first = new PlacementResolver(flatColumns());
  assert.equal(first.reserveStructure(gate, ref), null);
  assert.match(first.reserveStructure(tower, ref, undefined, columns)!, /intrudes into gate/);
  assert.equal(first.reserveStructure(tower, ref), null, 'rejection leaves no tower behind');
  const second = new PlacementResolver(flatColumns());
  assert.equal(second.reserveStructure(tower, ref, undefined, columns), null);
  assert.match(second.reserveStructure(gate, ref)!, /intrudes into tower/);
}

{
  // Both cells beside the seam belong to each post, but only at the joint.
  const resolver = new PlacementResolver(flatColumns());
  const post = { footprint: [1, 2], pivot: [0, 0, 0], height: 4 } as const;
  for (const x of [-3.5, 4.5]) {
    const pose = resolver.ground([x, 0], 0, post);
    assert.equal(resolver.reserveGround('post', pose, post), null);
  }
  const wire = { position: [0.5, 5, 0], footprint: [8, 1.32], facingDeg: 0 } as const;
  assert.equal(resolver.reserveMount('wire', wire, [3, 4], 0, true), null);
  assert.match(resolver.reserveMount('duplicate', wire, [3, 4], 0, true)!, /occupied by wire/);
}

{
  const terrain = flatColumns();
  terrain.heights[17 * 33 + 25] = 6;
  const resolver = new PlacementResolver(terrain);
  const post = { footprint: [1, 1], pivot: [0, 0, 0], height: 4 } as const;
  for (const x of [-3.5, 4.5]) {
    const pose = resolver.ground([x, 0.5], 0, post);
    assert.equal(resolver.reserveGround('post', pose, post), null);
  }
  const wire = { position: [0.5, 5.5, 0.5], footprint: [8, 0.1], facingDeg: 0 } as const;
  const load = { ...post, height: 3.5 };
  const obstacle = resolver.ground([3.5, 0.5], 0, load);
  assert.equal(resolver.reserveGround('load', obstacle, load), null);
  assert.match(resolver.reserveMount('wrong', wire, [3, 4], -1, true)!, /unanchored/);
  assert.equal(resolver.reserveMount('rising', wire, [3, 4], 1, true), null);
  assert.match(resolver.reserveMount('duplicate', wire, [3, 4], 1, true)!, /occupied/);
  assert.match(
    resolver.reserveGround('low', resolver.ground([-2.5, 0.5], 0, load), load)!,
    /occupied by rising/,
  );
}

for (const x of [3.5, -2.5]) {
  const terrain = flatColumns();
  terrain.heights[17 * 33 + 25] = 7;
  const resolver = new PlacementResolver(terrain);
  const post = { footprint: [1, 1], pivot: [0, 0, 0], height: 4 } as const;
  for (const end of [-3.5, 4.5])
    assert.equal(resolver.reserveGround('post', resolver.ground([end, 0.5], 0, post), post), null);
  const size = [1, 4, 1] as const;
  const grid = {
    ...arch.structures![first!.structure]!.grid!,
    size,
    originY: 0,
    states: ['minecraft:air', 'minecraft:stone'].map(cell),
    voxels: publishReadonly(new Int32Array(4).fill(1)),
  };
  const obstacle: WorldCompiledPlacement = {
    alias: 'obstacle',
    settlement: 'probe',
    structure: 'stone',
    position: [x, 5, 0.5],
    facingDeg: 0,
    footprint: [1, 1],
    padElevation: 5,
    maxClearanceDelta: 0,
  };
  assert.equal(
    resolver.reserveStructure(obstacle, { id: 'stone', size, emissiveAliases: {}, grid }, 5),
    null,
  );
  const wire = { position: [0.5, 6, 0.5], footprint: [8, 0.1], facingDeg: 0 } as const;
  const result = resolver.reserveMount('rising', wire, [3, 4], 2, true);
  if (x > 0) assert.equal(result, null);
  else assert.match(result!, /intrudes into obstacle/);
}

import { attachBridgeKits, cutBridgeBanks } from '../../src/compiler/world/bridgeKit';
import { columnLevel } from '../../src/compiler/world/placement';
import { worldLod0ColumnGrid } from '../../src/compiler/world/columnGrid';
{
  const terrain = flatColumns(1560, 130, 513);
  const { step } = worldLod0ColumnGrid(terrain);
  assert.ok(!Number.isInteger(step));
  terrain.heights.fill(archBridge.deckY! + 5);
  const reject = (name: string, reason: string): never => {
    throw new Error(name + reason);
  };
  const plan = () =>
    attachBridgeKits(
      [archBridge],
      arch.stampKits,
      terrain,
      (id) => arch.structures![id]!,
      reject,
    )[0]!;
  assert.throws(plan, /high bank/);
  cutBridgeBanks([archBridge], arch.stampKits, terrain, reject);
  const bridge = plan();
  const deck = bridge.kit!.filter((s) => designOf(s) === 'deck_slice');
  assert.ok(deck.length > 1 && deck.length < bridge.span * bridge.width);
  assert.equal(new Set(deck.map((s) => s.position.join(','))).size, deck.length);
  for (const {
    position: [x, y, z],
  } of deck)
    assert.equal(columnLevel(terrain, x, z), y + 1);
  assert.deepEqual(plan(), bridge);
  assert.deepEqual(
    placementViolations({
      ...arch,
      heightfield: { ...arch.heightfield, ...terrain },
      bridges: [bridge],
      scatters: [],
    }),
    [],
  );
}

import { publishReadonly } from '../../src/readonlyBuffer';
import type { WorldStructureRef, WorldCompiledPlacement } from '../../src/compiler/world/contract';
import { addStructures } from '../../src/compiler/world/placementFacts';
import { placementCenter } from '../../src/compiler/world/placement';
{
  const terrain = flatColumns(1560, 130, 513);
  const size = [5, 1, 1] as const;
  const grid = arch.structures![first!.structure]!.grid!;
  const moduleRef = (id: string, cells: number[]): WorldStructureRef => ({
    id,
    size,
    emissiveAliases: {},
    grid: {
      ...grid,
      id,
      size,
      originY: 0,
      states: ['minecraft:air', 'minecraft:stone'].map(cell),
      voxels: publishReadonly(new Int32Array(cells)),
    },
  });
  const podium = moduleRef('podium', [1, 0, 0, 0, 1]);
  const footprint = [5, 1] as const;
  const [x, z] = placementCenter(terrain, [0, 0], footprint, 0);
  const placement: WorldCompiledPlacement = {
    alias: 'stack',
    structure: 'podium',
    settlement: 'probe',
    position: [x, 5, z],
    facingDeg: 0,
    footprint,
    padElevation: 5,
    maxClearanceDelta: 0,
    stack: { frame: { footprint, offsetX: 0 }, levels: [{ structure: 'shaft', yOffset: 1 }] },
  };
  const check = (cells: number[], resolver = new PlacementResolver(terrain)) =>
    addStructures(
      resolver,
      [
        {
          name: 'probe',
          at: [0, 0],
          radius: 8,
          safeZone: 0,
          padElevation: 5,
          placements: [placement],
        },
      ],
      { podium, shaft: moduleRef('shaft', cells) },
      [],
    );
  const resolver = new PlacementResolver(terrain);
  const aligned = [1, 0, 0, 0, 1];
  assert.deepEqual(check(aligned, resolver), []);
  assert.match(check([1, 0, 1, 0, 1]).join(), /unsupported stack contact/);
  assert.match(check([0, 0, 0, 0, 0]).join(), /unsupported stack contact/);
  const wall = {
    x: -2,
    y: 6,
    z: Math.floor(z),
    kind: 'retaining_wall',
    tile: 'stone_brick',
    shape: 'full',
    facing: 0,
  } as const;
  assert.match(resolver.addCivil([wall]).issues.join(), /intrudes into stack\/1/);
  assert.deepEqual(resolver.addCivil([{ ...wall, x: 0 }]).issues, []);
  terrain.heights[256 * 513 + 255] = 12;
  assert.match(check(aligned).join(), /unsupported building pad/);
}

for (const settlement of walled.settlements) {
  const rows = new Map<string, number>();
  for (const panel of settlement.village?.props ?? []) {
    if (panel.kind !== 'fence' && panel.kind !== 'gate') continue;
    const row = panel.id.split('_').slice(1, -1).join('_');
    const [x, , z] = panel.position;
    const across = panel.facingDeg % 180 ? x : z;
    assert.equal(rows.get(row) ?? across, across, row);
    rows.set(row, across);
  }
}

// Declared structure kit module reachability & transitive structure-import resolution.
{
  const TREES = testTreePackage();
  const sSrc = (id: string) =>
    `ashfox 1\nstructure ${id} { size = (12b, 6b, 4b); palette { stone = stone_bricks; } box { from = (0b, 0b, 0b); to = (11b, 0b, 3b); block = stone; } }`;
  const wSrc = `ashfox 1\nworld kit_probe { import "../structures/hall.ashfox" as hall;\n${VILLAGE_TREE_IMPORTS}\n${livestockImports}\n  terrain { size = 128u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }\n  region core { landform = continent; at = (0, 0); radius = 60; elevation = 30; climate = temperate; blend = 12; }\n  settlement s { at = (0, 0); radius = 10; dressing = low; buildings { use a : hall { offset = (0, 0, 0); facing = west; } } }\n}`;
  const compileKit = (
    ids: readonly string[],
    props = testModelWorkspace(livestockEntries.map((e) => e.name)),
  ) =>
    compileDirectoryWorkspace(
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'kit_ws',
        packages: [
          ...props.packages,
          {
            name: 'kit_ws',
            root: 'assets/worlds',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              dependencies: [],
              entries: [{ name: 'kit_probe', path: 'kit_probe.ashfox' }],
              modules: [],
            },
          },
          {
            ...TREES.package,
            manifest: {
              ...TREES.package.manifest,
              modules: [
                ...TREES.package.manifest.modules,
                ...ids.map((id) => ({ subpath: `./${id}`, path: `${id}.ashfox` })),
              ],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'dist/build' },
        exports: [],
      }),
      [
        ...ids.map((id) => ({
          path: `assets/structures/${id}.ashfox`,
          source: sSrc(`long_${id}`),
        })),
        ...TREES.files,
        ...props.files,
        { path: 'assets/worlds/kit_probe.ashfox', source: wSrc },
      ],
      TREES.libs,
    );
  const reached = compileKit(['hall'], testPropWorkspace(livestockEntries.map((e) => e.name)));
  assert.ok(
    reached.ok &&
      reached.products.length === 1 &&
      reached.products[0]!.kind === 'world' &&
      reached.products[0]!.world.settlements[0]!.placements[0]!.structure === 'long_hall',
  );
  const unreached = compileKit(['hall', 'annex']);
  assert.ok(
    !unreached.ok &&
      /Every declared module must be reachable/.test(JSON.stringify(unreached.diagnostics)),
  );

  const entry = 'worlds/probe.ashfox',
    root = 'structures/root.ashfox',
    parts = 'structures/modules/parts.ashfox';
  const mkFix = (id: string, role: string) => {
    const world = parseWorldSource(
      `ashfox 1\nworld probe { import "../structures/root.ashfox" as ${id}; terrain { size = 64u; chunk_size = 64u; } ${role === 'hall' ? 'settlement town { at = (0, 0); radius = 16; buildings { hallway as home; } }' : ''} }`,
      entry,
    );
    const files = new Map([
      [
        root,
        `ashfox 1\nstructure ${id} { import "./modules/parts.ashfox" as parts; traits { tags = [${role}]; } size = (3b, 3b, 3b); export design small {} place parts.Post { at = (0b, 0b, 0b); } }`,
      ],
    ]);
    const reads: string[] = [];
    return {
      files,
      reads,
      resolve: () =>
        resolveWorldStructures(testStructureCatalog, world, entry, (p) => {
          reads.push(p);
          return files.get(p);
        }),
    };
  };
  const miss = (file: string, spec: string) => (err: unknown) =>
    err instanceof WorldInputError &&
    err.detail.code === 'world.import' &&
    err.detail.file === file &&
    err.detail.actual === spec;
  for (const [id, role] of [
    ['hallway', 'hall'],
    ['english_oak', 'tree'],
    ['natural_boulder', 'prop'],
  ] as const) {
    const { files, resolve } = mkFix(id, role);
    assert.throws(resolve, miss(root, './modules/parts.ashfox'), id);
    files.set(
      parts,
      'ashfox 1\nmodule parts { import "../missing.ashfox" as absent; export prefab Post { place absent.Block { at = (0b, 0b, 0b); } } }',
    );
    assert.throws(resolve, miss(parts, '../missing.ashfox'), id);
  }
  const okFix = mkFix('hallway', 'hall');
  okFix.files.set(
    parts,
    'ashfox 1\nmodule parts { palette { stone = stone; } export prefab Post { set { at = (0b, 0b, 0b); block = stone; } } }',
  );
  const { structures } = okFix.resolve();
  assert.ok(structures.get('hallway')?.grid && structures.get('hallway.small')?.grid);
  assert.deepEqual(okFix.reads, [root, parts]);
}
