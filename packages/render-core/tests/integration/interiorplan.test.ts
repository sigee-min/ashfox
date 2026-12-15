import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { StructureObservationPayload } from '../../../../packages/render-core/src/glbStruct';
import {
  createInteriorCameraResolver,
  planInteriorTiles,
} from '../../../../packages/render-core/src/observation/structCamera';

type Room = StructureObservationPayload['rooms'][number];

const room = (name: string, x: number, width: number, depth: number): Room => ({
  name,
  kind: 'hall',
  acousticSpace: 'stone_hall',
  from: [x, 0, 10],
  to: [x + width, 5, 10 + depth],
  enclosed: true,
});

const payload = (rooms: readonly Room[]): StructureObservationPayload => ({
  id: 'interior-sheet',
  glb: new Uint8Array(),
  size: [120, 20, 40],
  rooms,
  floors: [],
  surfaces: [],
  isTree: false,
  playableMeta: {
    schemaVersion: 1,
    id: 'interior-sheet',
    unitsPerBlock: 1,
    bounds: { min: [-60, 0, -20], max: [60, 20, 20] },
    colliders: [],
    zones: [],
    lights: [],
    interactables: [],
    sockets: [],
    navigation: { entryCells: [], floorLevels: [], walkableCellCount: 0 },
  },
});

const courtyard: Room = { ...room('courtyard', 0, 100, 40), kind: 'courtyard' };
const openHall: Room = { ...room('open hall', 0, 90, 30), enclosed: false };
const rooms = [
  room('zeta', 8, 8, 8),
  room('loft', 24, 5, 4),
  room('atrium', 40, 8, 8),
  room('studio', 56, 5, 4),
  room('annex', 72, 5, 4),
];
const cases = [
  [
    3,
    [
      ['ATRIUM', -15.5],
      ['ZETA', -47.5],
      ['LOFT', -33],
      ['THRESHOLD / HERO', -15.5],
    ],
  ],
  [
    4,
    [
      ['ATRIUM', -15.5],
      ['ZETA', -47.5],
      ['LOFT', -33],
      ['STUDIO', -1],
    ],
  ],
  [
    5,
    [
      ['ATRIUM', -15.5],
      ['ZETA', -47.5],
      ['ANNEX', 15],
      ['LOFT', -33],
    ],
  ],
] as const;

const root = new THREE.Group();
const distantMesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
distantMesh.position.set(100, 100, 100);
root.add(distantMesh);
root.updateMatrixWorld(true);
try {
  for (const [count, expected] of cases) {
    const input = payload([courtyard, ...rooms.slice(0, count), openHall]);
    const plan = planInteriorTiles(input);
    const resolveCamera = createInteriorCameraResolver(root, input);
    const cameras = plan.map(resolveCamera);
    assert.deepEqual(
      plan.map((tile, index) => [tile.label, cameras[index]!.lookAt[0]]),
      expected,
      `${count} enclosed rooms`,
    );
    assert.ok(cameras[0]!.eye[0] !== cameras[0]!.lookAt[0], 'raycast chose an inset eye');
    if (count === 3) {
      const [primary, , , threshold] = cameras;
      assert.ok(primary && threshold);
      for (const axis of [0, 2] as const) {
        const center = primary.lookAt[axis];
        assert.equal(threshold.lookAt[axis], center);
        assert.ok((threshold.eye[axis] - center) * (primary.eye[axis] - center) < 0);
      }
    }
  }

  const tight = payload([room('a', 0, 2, 2), room('b', 4, 2, 2), room('c', 8, 2, 2)]);
  const tightPlan = planInteriorTiles(tight);
  const resolveTightCamera = createInteriorCameraResolver(root, tight);
  assert.equal(tightPlan[3]!.label, 'THRESHOLD / HERO');
  assert.deepEqual(resolveTightCamera(tightPlan[3]!), resolveTightCamera(tightPlan[0]!));
} finally {
  distantMesh.geometry.dispose();
  distantMesh.material.dispose();
}

const noRooms = payload([courtyard, openHall]);
const navigation = { ...noRooms.playableMeta.navigation, floorLevels: [0, 7, 11] };
const withNavigation = { ...noRooms, playableMeta: { ...noRooms.playableMeta, navigation } };
const withFloor = { ...withNavigation, floors: [{ name: 'mezzanine', y: 3, height: 4 }] };
const short = { ...noRooms, size: [120, 8, 40] as const };

for (const [input, expected] of [
  [short, [['ROOM 1', 2.6]]],
  [
    noRooms,
    [
      ['ROOM 1', 2.6],
      ['ROOM 2', 7.6],
    ],
  ],
  [withFloor, [['ROOM 1', 5.6]]],
  [
    withNavigation,
    [
      ['ROOM 1', 2.6],
      ['ROOM 2', 8.6],
      ['ROOM 3', 12.6],
      ['THRESHOLD / HERO', 2.6],
    ],
  ],
] as const) {
  const resolveCamera = createInteriorCameraResolver(new THREE.Group(), input);
  const plan = planInteriorTiles(input);
  assert.deepEqual(
    plan.map((tile) => [tile.label, resolveCamera(tile).eye[1]]),
    expected,
  );
  if (plan.length === 4) {
    assert.equal(resolveCamera(plan[3]!).eye[0], -resolveCamera(plan[0]!).eye[0]);
  }
}
