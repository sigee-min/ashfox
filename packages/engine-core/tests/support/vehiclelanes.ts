import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LifeVehicles } from '../../../../packages/library/sdk/three/adapters/v185';
import type { WorldCompiledLane, WorldCompiledSettlement } from '../../src/compiler/world/contract';
import { laneLength } from '../../src/compiler/world/village/laneLength';
import { isArterialLane, sampleLanePoints } from '../../src/compiler/world/village/modernLane';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadSurface';
import { bakeModernUrbanCurbBorders } from '../../src/compiler/world/village/urbanCurb';
import { planVehicles } from '../../src/compiler/world/village/vehicles';
import { syntheticNpcKit } from './npckit';
import { makeEnv } from './worldpaving';

type Drive = (lanes: readonly WorldCompiledLane[]) => ReturnType<typeof planVehicles>;
const road = (rank: WorldCompiledLane['rank'], y: number, width = 5.19): WorldCompiledLane => ({
  id: String(y),
  ...(rank ? { rank } : {}),
  width,
  points: [
    [0, y, 0],
    [12, y, 0],
  ],
});

const testBudget = (drive: Drive) => {
  let reads = 0;
  const trailing = new Proxy(
    Array.from({ length: 4096 }, (_, i) => [i, 0, 0] as const),
    {
      get(target, key) {
        if (key !== 'length') reads++;
        return Reflect.get(target, key);
      },
    },
  );
  const wide = Array.from({ length: 7 }, (_, i) => road('avenue', i, 5.2));
  const loops = drive([...wide, { ...road('ring', 8), points: trailing }]);
  assert.equal(reads, 0);
  assert.equal(loops.length, 14);
  assert.deepEqual(loops[13]!.points, [
    [12, 6, -1.25],
    [0, 6, -1.25],
  ]);
  assert.equal(laneLength(trailing, 12), 12);
  assert.ok(reads <= 24);
  assert.equal(drive([road('ring', 9), ...wide]).length, 14);
};

const testPreference = (drive: Drive) => {
  const side = [
    road(undefined, 0),
    road('secondary', 1),
    road('alley', 2),
    road('stepped_alley', 3),
    road('quay_walk', 4),
  ];
  const preferred = [road('ring', 5), road('avenue', 6)];
  const aliases = [...side, ...preferred].map((l) => ({ ...l, targetAlias: 'station' }));
  const elevations = (lanes: readonly WorldCompiledLane[]) =>
    drive(lanes).map((v) => v.points[0]![1]);
  const lanes = [...side, ...aliases, ...preferred];
  assert.deepEqual(
    elevations(lanes),
    lanes.filter(isArterialLane).map((l) => l.points[0]![1]),
  );
  const short = {
    ...road('avenue', 7),
    points: [
      [0, 0, 0],
      [11.99, 50, 0],
    ] as const,
  };
  assert.deepEqual(elevations([...aliases, ...side, short]), [0, 1, 2, 3, 4]);
};

const testHorizontalDistance = () => {
  for (const end of [0, 8, 9, 12]) {
    const lane: WorldCompiledLane = {
      ...road('ring', 0, 4),
      points: [
        [0, 0, 0],
        [0, 20, 0],
        [0, 20, 0],
        [end / 2, 20, 0],
        [end, 0, 0],
      ],
    };
    assert.equal(laneLength(lane.points), end);
    const samples = sampleLanePoints(lane, 2);
    assert.equal(samples.length, Math.round(end / 2));
    assert.ok(samples.every((s) => s.totalLen === end));
    const env = makeEnv(33, 32);
    bakeModernUrbanCurbBorders(lane, env, () => false);
    // The grate at metre six requires three more horizontal metres before the end.
    assert.equal(env.roadSurface.includes(URBAN_ROAD_SURFACE_CODES.stormDrainGrate), end >= 9);
  }
};

const corner = 4096;
const createVehicles = () => {
  const loops = [0, 10000].map((z) => ({
    id: String(z),
    model: 'parked_sedan',
    kind: 'sedan' as const,
    color: 0xffffff,
    speedMps: 1,
    stages: ['noon'],
    points: [
      ...Array.from({ length: corner + 1 }, (_, i) => [i, 0, z] as const),
      [corner, 0, z] as const,
      [corner, 0, z + 10] as const,
    ],
  }));
  return new LifeVehicles(loops, syntheticNpcKit(['parked_sedan']).kit);
};

const testTrackProbes = () => {
  const vehicles = createVehicles();
  // The SDK declarations hide private fleet state. Instrument only the fields used by draw.
  const tracks: readonly {
    cumLen: readonly number[];
    dist: number;
    cycleLen: number;
    totalLen: number;
  }[] = vehicles['fleets'][0]!['tracks'];
  const probes = tracks.map(() => 0);
  tracks.forEach((track, i) => {
    const cumLen = new Proxy(track.cumLen, {
      get(target, key) {
        if (key !== 'length') probes[i] = probes[i]! + 1;
        return Reflect.get(target, key);
      },
    });
    Object.defineProperty(track, 'cumLen', { value: cumLen });
    track.dist = corner - 1;
  });
  const cycle = tracks[0]!.cycleLen;
  for (const [dt, x, z, heading] of [
    [1, corner, 0, -1],
    [cycle * 1000 + 4, corner, 4, 0],
    [6, corner, 10, 0],
    [6, 0, 0, 0],
    [4, 4, 0, -1],
  ] as const) {
    probes.fill(0);
    vehicles.draw(dt, 'noon', { x: 0, z: 0 }, 5000, 0);
    tracks.forEach((track, i) => {
      assert.ok(probes[i]! > 0 && probes[i]! <= Math.ceil(Math.log2(track.cumLen.length)) + 3);
      const matrix = new THREE.Matrix4();
      vehicles.meshes[0]!.getMatrixAt(i, matrix);
      assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(matrix).toArray(), [
        x,
        0,
        z + i * 10000,
      ]);
      const visible = i === 0 && track.dist > 0 && track.dist < track.totalLen;
      assert.equal(matrix.getMaxScaleOnAxis(), visible ? 1 : 0);
      assert.ok(Math.abs(matrix.elements[8]! - (visible ? heading : 0)) < 1e-6);
    });
  }
  vehicles.dispose();
};

export const testVehicleLanes = (station: WorldCompiledSettlement): void => {
  const drive: Drive = (lanes) =>
    planVehicles({ ...station, village: { ...station.village!, lanes } });
  testBudget(drive);
  testPreference(drive);
  testHorizontalDistance();
  testTrackProbes();
};
