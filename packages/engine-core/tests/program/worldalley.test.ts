import { verifyDoors } from './doorconnections';
import { district } from '../support/district';
import assert from 'node:assert/strict';

import type {
  WorldCompiledRoad,
  WorldProduct,
  WorldVillageProp,
} from '../../src/compiler/world/contract';
import { distToPlacementBox, placementWorldPoint } from '../../src/compiler/world/footprint';
import { distToPolyline2d } from '../../src/compiler/world/landUse';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { bakeLaneCurbBorders } from '../../src/compiler/world/village/curbing';
import { reseatVillageProps } from '../../src/compiler/world/village/dressing';
import type { VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { firstWallWidth } from '../../src/compiler/world/village/wallBase';
import { wearStreets } from '../../src/compiler/world/village/streetWear';
import { isWorldPropAsset, propSpecOf } from '../../src/compiler/world/village/propCatalog';
import { buildingAt, isUnbuiltGround } from '../../src/compiler/world/village/shell';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { partitionScatterByCost } from '../../src/export/targets/gltf/world/worldScatterInst';
import { roadSurfaceAt, surfaceIndexOf } from '../../src/compiler/world/roadSurface';

verifyDoors();

type Settlement = WorldProduct['settlements'][number];
type Village = NonNullable<Settlement['village']>;
type Xz = readonly [number, number];

const GROUND_KINDS = ['barrels', 'crates', 'sacks', 'firewood', 'planter', 'herb_pots', 'bench'];

const entriesOf = (w: WorldProduct, s: Settlement) =>
  s.placements.map((placement) => ({
    placement,
    structureRef: w.structures![placement.structure]!,
  }));

const streetsOf = (v: Village) => v.lanes.filter((l) => !l.targetAlias);
const isWallProp = (p: WorldVillageProp): boolean => p.id.startsWith('wall_');

/** Points over a prop's ground, a hair inside its edge. */
const groundOf = (p: WorldVillageProp): readonly Xz[] => {
  const [w, d] = propSpecOf(p.asset as Parameters<typeof propSpecOf>[0]).half;
  return [-0.95, -0.5, 0, 0.5, 0.95].flatMap((u) =>
    [-0.95, 0, 0.95].map((v): Xz => {
      const at = placementWorldPoint(p, [u * w, 0, v * d]);
      return [at[0], at[2]];
    }),
  );
};

const testStreetsAreIntimateAndPatched = (w: WorldProduct, s: Settlement): void => {
  const hf = w.heightfield;
  const laid = new Map<string, number>();
  let cells = 0;
  for (const lane of streetsOf(s.village!)) {
    const [least, most] = lane.rank === 'avenue' ? [4.5, 5.5] : [3, 4];
    assert.ok(lane.width >= least && lane.width <= most, `${lane.id} is ${lane.width}m wide`);
    for (const [x, , z] of lane.points) {
      const idx = worldGridIndex(hf, x, z);
      assert.ok(hf.roadMask[idx]! >= 0.36, `${s.name} ${lane.id} keeps a paved middle`);
      for (const off of [-2, -1, 0, 1, 2]) {
        const i = worldGridIndex(hf, x + off, z + off);
        const name = hf.roadMask[i]! < 0.36 ? 'turf' : roadSurfaceAt(hf.roadSurface[i]!).name;
        laid.set(name, (laid.get(name) ?? 0) + 1);
        cells += 1;
      }
    }
  }
  for (const name of ['cobble', 'stone', 'dirt', 'turf']) {
    const share = (laid.get(name) ?? 0) / cells;
    assert.ok(share > 0.03 && share < 0.7, `${s.name} streets are ${share * 100}% ${name}`);
  }
};

const testWallsAreGroundedWithoutClipping = (w: WorldProduct, s: Settlement): void => {
  const entries = entriesOf(w, s);
  const props = s.village!.props;
  const against = props.filter(isWallProp);
  assert.ok(against.length >= s.placements.length * 4, `${s.name} grounds its walls`);
  for (const kind of GROUND_KINDS) {
    assert.ok(
      props.some((p) => p.kind === kind),
      `${s.name} sets out ${kind}`,
    );
  }
  for (const p of against) {
    for (const at of groundOf(p)) {
      const hit = entries.find((e) => !isUnbuiltGround(e, at));
      assert.ok(!hit, `${s.name} ${p.id} clips ${hit?.placement.alias}`);
    }
  }
};

/** Doors and the middle of every street stay open 1.2 m wide. */
const testNobodyIsBlocked = (s: Settlement): void => {
  for (const p of s.village!.props) {
    if (!isWorldPropAsset(p.asset)) continue;
    const { half, hangs, underfoot } = propSpecOf(p.asset);
    if (hangs || underfoot || p.kind === 'gate') continue;
    const box = { ...p, footprint: [half[0] * 2, half[1] * 2] as const };
    for (const { alias, doorThreshold: door } of s.placements) {
      const gap = distToPlacementBox(box, door![0], door![1]);
      assert.ok(gap >= 0.6, `${s.name} ${p.id} stands ${gap}m from the door of ${alias}`);
    }
    if (!isWallProp(p)) continue;
    for (const lane of streetsOf(s.village!)) {
      const near = Math.min(...groundOf(p).map(([x, z]) => distToPolyline2d(x, z, lane.points)));
      assert.ok(near >= 0.6, `${s.name} ${p.id} narrows ${lane.id}`);
    }
  }
};

const levelAt = ({ heightfield: hf }: WorldProduct, x: number, z: number): number =>
  sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, x, z);

const testKerbsFrameMainStreets = (w: WorldProduct, s: Settlement): void => {
  const v = s.village!;
  const kerbs = v.props.filter((p) => p.kind === 'kerb');
  assert.ok(kerbs.length >= 80, `${s.name} has ${kerbs.length} kerbstones`);
  const avenues = streetsOf(v).filter((l) => l.rank === 'avenue');
  for (const k of kerbs) {
    const [x, y, z] = k.position;
    const offSquare = Math.hypot(x - v.plazaCenter[0], z - v.plazaCenter[1]) - v.plazaRadius;
    const offStreet = Math.min(
      ...avenues.map((l) => distToPolyline2d(x, z, l.points) - l.width * 0.5),
    );
    assert.ok(offSquare < 1 || Math.abs(offStreet) < 1.6, `${k.id} frames nothing`);
    for (const p of s.placements) {
      const door = p.doorThreshold!;
      assert.ok(Math.hypot(x - door[0], z - door[1]) > 0.6, `${k.id} trips ${p.alias}`);
    }
    const [dx, dz] = k.facingDeg === 90 ? [0.5, 0] : [0, 0.5];
    for (const side of [-1, 1]) {
      assert.equal(levelAt(w, x + dx * side, z + dz * side), y, `${k.id} lies flat`);
    }
  }
};

const heightsOf = (w: WorldProduct, p: WorldVillageProp): readonly number[] =>
  resolvePropBundle(p.asset as Parameters<typeof propSpecOf>[0], w.models).solid.positions.filter(
    (_, i) => i % 3 === 1,
  );

const testLinesAreTiedToWallsOverhead = (w: WorldProduct, s: Settlement): number => {
  const entries = entriesOf(w, s);
  const lines = s.village!.props.filter((p) => p.kind === 'bunting' || p.kind === 'alley_laundry');
  for (const p of lines) {
    const ys = heightsOf(w, p);
    assert.ok(Math.min(...ys) >= 3.6 && Math.max(...ys) <= 4.8, `${p.id} hangs clear of heads`);
    const reach = propSpecOf(p.asset as 'bunting_long').half[0] * p.stretchX!;
    const held = [-1, 1].map((end) => {
      const at = placementWorldPoint(p, [end * (reach - 0.02), 0, 0]);
      return entries.find((e) => buildingAt(e, at[0], p.position[1] + 4.55, at[2]) === 'solid');
    });
    assert.ok(held[0] && held[1] && held[0] !== held[1], `${s.name} ${p.id} joins two houses`);
  }
  return lines.length;
};

const testLanternsHangUnderEaves = (w: WorldProduct, s: Settlement): void => {
  const entries = entriesOf(w, s);
  const lamps = s.village!.props.filter((p) => p.kind === 'eave_lantern');
  assert.ok(lamps.length >= s.placements.length * 0.5, `${s.name} hangs ${lamps.length} lanterns`);
  for (const p of lamps) {
    assert.ok(p.emitsLight, `${p.id} is lit`);
    assert.ok(Math.min(...heightsOf(w, p)) >= 2.6, `${p.id} clears heads`);
    const wall = placementWorldPoint(p, [0, 0, -0.5]);
    const y = p.position[1] + 3.2;
    assert.ok(
      entries.some((e) => buildingAt(e, wall[0], y, wall[2]) === 'solid'),
      `${s.name} ${p.id} bracket is let into a wall`,
    );
  }
};

/** Instancing saves bytes but costs draws, so a crowded chunk keeps only its best groups. */
const testInstancedGroupsAreCapped = (w: WorldProduct): void => {
  const placed = w.settlements
    .flatMap((s) => s.village?.props ?? [])
    .flatMap(({ asset, position }) =>
      isWorldPropAsset(asset) ? [{ asset, position, rotationY: 0, scale: 1 }] : [],
    );
  const { instancedGroups, coalesced } = partitionScatterByCost(placed, w.models);
  assert.equal(instancedGroups.length, 10);
  const instanced = instancedGroups.reduce((n, [, group]) => n + group.length, 0);
  assert.equal(instanced + coalesced.length, placed.length, 'every prop is drawn once');
};

const testAuthoredHairpin = (): void => {
  const gridSize = 64;
  const data = gridSize ** 2;
  const env: VillageTerrainEnv = {
    gridSize,
    size: gridSize,
    cellSize: 1,
    seaLevel: 0,
    heights: new Float32Array(data).fill(10),
    baseHeights: new Float32Array(data).fill(10),
    riverMask: new Float32Array(data),
    waterLevel: new Float32Array(data),
    lockedPads: new Uint8Array(data),
    roadMask: new Float32Array(data),
    roadSurface: new Uint8Array(data),
  };
  const road: WorldCompiledRoad = {
    name: 'hairpin',
    kind: 'road',
    surface: 'sand',
    width: 3,
    maxSlopeLimit: 0.2,
    actualMaxSlope: 0,
    points: [
      [-6, 10, 0],
      [-6, 10, 20],
      [6, 10, 20],
      [6, 10, 0],
    ],
  };
  const sand = surfaceIndexOf('sand');
  const onRoad = 32 * gridSize + 26;
  env.roadMask[onRoad] = 1;
  env.roadSurface[onRoad] = sand;
  wearStreets(
    {
      at: [0, 0],
      radius: 6,
      center: 'none',
      plazaCenter: [0, 0],
      plazaRadius: 4,
      regime: 'medieval_town',
    },
    [],
    [road],
    [],
    env,
    new Uint8Array(data),
  );
  assert.equal(
    env.roadMask[32 * gridSize + 32],
    0,
    'wear does not pave a chord across the hairpin',
  );
  assert.equal(env.roadMask[onRoad], 1);
  assert.equal(env.roadSurface[onRoad], sand, 'wear preserves authored sand');

  const lane = {
    id: 'street',
    rank: 'avenue',
    width: 4,
    points: [
      [-6, 10, 4],
      [6, 10, 4],
    ],
  } as const;
  const buildings = new Uint8Array(data);
  const edge = 39 * gridSize + 32;
  bakeLaneCurbBorders({ regime: 'medieval_town', entries: [] }, lane, env, buildings);
  assert.equal(env.roadMask[edge], 0, 'an exposed medieval edge has no painted kerb');
  bakeLaneCurbBorders({ regime: 'modern_urban', entries: [] }, lane, env, buildings);
  assert.ok(env.roadMask[edge]! > 0, 'modern streets still paint the edge');
};

const testRetainedKerbs = (s: Settlement): void => {
  const village = s.village!;
  const props = [0, 8].map((x) => ({
    kind: 'kerb',
    asset: 'kerb_stone',
    id: String(x),
    scale: 1,
    facingDeg: 90,
    position: [x, 7, 0] as const,
  }));
  const placementReport = {
    ...village.placementReport!,
    props: { kerb: { requested: 3, placed: 2 } },
  };
  for (const stepped of [true, false]) {
    const heights = Float32Array.from({ length: 65 ** 2 }, (_, i) =>
      stepped && i % 65 > 32 ? 11 : 7,
    );
    const [result] = reseatVillageProps(
      [{ ...s, village: { ...village, props, placementReport } }],
      heights,
      65,
      64,
      32,
    );
    const kept = result!.village!;
    assert.deepEqual(
      kept.props.map((p) => p.id),
      stepped ? ['8'] : ['0', '8'],
    );
    assert.deepEqual(kept.placementReport!.props.kerb, { requested: 3, placed: kept.props.length });
    assert.equal(placementReport.props.kerb.placed, 2);
  }
};

const testSuspendedPropsKeepAnchors = (s: Settlement): void => {
  const village = s.village!;
  const props = village.props.filter((p) => p.kind === 'eave_lantern' || p.kind === 'bunting');
  const anchors = props.map((p) => ({
    ...p,
    position: [p.position[0], 14, p.position[2]] as const,
  }));
  assert.ok(anchors.some((p) => p.kind === 'eave_lantern'));
  assert.ok(anchors.some((p) => p.kind === 'bunting'));
  const heights = new Float32Array(192 ** 2).fill(7);
  const [result] = reseatVillageProps(
    [{ ...s, village: { ...village, props: anchors } }],
    heights,
    192,
    192,
    32,
  );
  assert.deepEqual(
    result?.village?.props,
    anchors,
    'changed columns leave wall and span elevations intact',
  );
};

// A repeated choice retains its weight. Reject array methods and count
// indexed reads so even a first fit cannot eagerly copy the remaining choices.
{
  const assets = ['wall_ivy', 'grain_sacks', 'wall_ivy', 'flower_trough', 'herb_pots'] as const;
  for (const length of [2, 3, 4, 5]) {
    const choices = assets.slice(0, length);
    for (let turn = 0; turn < length * 2; turn += 1) {
      const start = turn % length;
      const order = choices.slice(start).concat(choices.slice(0, start));
      for (let fit = 0; fit <= length; fit += 1) {
        const reads: number[] = [];
        const indexed = new Proxy(choices, {
          get(target, key) {
            if (key === 'length') return target.length;
            assert.match(String(key), /^\d+$/);
            reads.push(Number(key));
            return target[Number(key)];
          },
        });
        const attempts: string[] = [];
        const width = firstWallWidth(indexed, turn, (asset) => {
          attempts.push(asset);
          return attempts.length === fit + 1 ? 1.75 : 0;
        });
        assert.equal(width, fit < length ? 1.75 : 0);
        assert.deepEqual(attempts, order.slice(0, fit + 1));
        assert.deepEqual(
          reads,
          attempts.map((_, i) => (start + i) % length),
        );
      }
    }
  }
}

testAuthoredHairpin();

let lines = 0;
for (const plan of ['plaza_ring', 'crossroads', 'main_street']) {
  const w = district(plan);
  for (const s of w.settlements) {
    testStreetsAreIntimateAndPatched(w, s);
    testWallsAreGroundedWithoutClipping(w, s);
    testNobodyIsBlocked(s);
    testKerbsFrameMainStreets(w, s);
    testLanternsHangUnderEaves(w, s);
    testRetainedKerbs(s);
    testSuspendedPropsKeepAnchors(s);
    lines += testLinesAreTiedToWallsOverhead(w, s);
  }
  testInstancedGroupsAreCapped(w);
}
assert.ok(lines >= 10, `${lines} lines hang across the fixture streets`);
console.log('worldalley tests ok');
