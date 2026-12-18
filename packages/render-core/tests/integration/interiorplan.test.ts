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

const root = new THREE.Group();
const distantMesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
distantMesh.position.set(100, 100, 100);
root.add(distantMesh);
root.updateMatrixWorld(true);
try {
  for (const [count, expected] of [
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
  ] as const) {
    const input = payload([courtyard, ...rooms.slice(0, count), openHall]);
    const plan = planInteriorTiles(input);
    const cameras = plan.map(createInteriorCameraResolver(root, input));
    assert.deepEqual(
      plan.map((t, i) => [t.label, cameras[i]!.lookAt[0]]),
      expected,
    );
    assert.ok(cameras[0]!.eye[0] !== cameras[0]!.lookAt[0]);
    if (count === 3) {
      for (const axis of [0, 2] as const) {
        const c = cameras[0]!.lookAt[axis];
        assert.equal(cameras[3]!.lookAt[axis], c);
        assert.ok((cameras[3]!.eye[axis] - c) * (cameras[0]!.eye[axis] - c) < 0);
      }
    }
  }
  const tight = payload([room('a', 0, 2, 2), room('b', 4, 2, 2), room('c', 8, 2, 2)]);
  const tightPlan = planInteriorTiles(tight);
  const resTight = createInteriorCameraResolver(root, tight);
  assert.deepEqual(resTight(tightPlan[3]!), resTight(tightPlan[0]!));
} finally {
  distantMesh.geometry.dispose();
  distantMesh.material.dispose();
}

const noRooms = payload([courtyard, openHall]);
const withNav = {
  ...noRooms,
  playableMeta: {
    ...noRooms.playableMeta,
    navigation: { ...noRooms.playableMeta.navigation, floorLevels: [0, 7, 11] },
  },
};
const withFloor = {
  ...withNav,
  floors: [{ name: 'mezzanine', y: 3, height: 4 }],
};
for (const [input, expected] of [
  [{ ...noRooms, size: [120, 8, 40] as const }, [['ROOM 1', 2.6]]],
  [
    noRooms,
    [
      ['ROOM 1', 2.6],
      ['ROOM 2', 7.6],
    ],
  ],
  [withFloor, [['ROOM 1', 5.6]]],
  [
    withNav,
    [
      ['ROOM 1', 2.6],
      ['ROOM 2', 8.6],
      ['ROOM 3', 12.6],
      ['THRESHOLD / HERO', 2.6],
    ],
  ],
] as const) {
  const plan = planInteriorTiles(input);
  const resolve = createInteriorCameraResolver(new THREE.Group(), input);
  assert.deepEqual(
    plan.map((t) => [t.label, resolve(t).eye[1]]),
    expected,
  );
  if (plan.length === 4) assert.equal(resolve(plan[3]!).eye[0], -resolve(plan[0]!).eye[0]);
}
