import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { StructureObservationPayload } from '../../../../packages/render-core/src/glbStruct';
import {
  createInteriorCameraResolver,
  planInteriorTiles,
} from '../../../../packages/render-core/src/observation/structCamera';
import { createOrbitController } from '../../../../packages/render-core/src/viewer/orbit';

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

// Orbit fit: an independent projection of the eight corners of each box, in a host 500 high.
const host = { clientWidth: 0, clientHeight: 500 };
const orbit = createOrbitController({ host: host as HTMLElement, enableDblClickReset: false });
const arm = () => {
  const { position, target } = orbit.getPose();
  return new THREE.Vector3(...position).sub(new THREE.Vector3(...target));
};
const fits = ({ min, max }: THREE.Box3, label: string) => {
  const { position, target, fov, near, far, aspect } = orbit.getPose();
  const eye = new THREE.PerspectiveCamera(fov, aspect, near, far);
  eye.position.set(...position);
  eye.lookAt(...target);
  eye.updateMatrixWorld();
  const size = max.clone().sub(min);
  let reach = 0;
  for (let i = 0; i < 8; i += 1) {
    const c = new THREE.Vector3(i & 1, (i >> 1) & 1, i >> 2).multiply(size).add(min);
    const p = c.project(eye);
    assert.ok(Math.abs(p.z) <= 1, label);
    reach = Math.max(reach, Math.abs(p.x), Math.abs(p.y));
  }
  // The limiting corner sits on the padding edge, so nothing is smaller than it needs to be.
  assert.ok(Math.abs(reach - 0.95) < 1e-6, `${label} ${reach}`);
};
for (const [name, from, to] of [
  ['tall', [-1, 0, -1], [1, 20, 1]],
  ['deep', [-1.5, 0, -15], [1.5, 3, 15]],
  ['flat', [-8, 0, -8], [8, 1, 8]],
  ['off-origin', [40, 7, -30], [46, 19, -22]],
] as const) {
  const box = new THREE.Box3().setFromArray([...from, ...to]);
  for (const width of [300, 500, 1100]) {
    host.clientWidth = width;
    orbit.frameBounds(box);
    fits(box, `${name} ${width} first view`);
    for (const view of ['front', 'side', 'top', 'iso', 'reset', 0.7]) {
      orbit.setAngle(view, true);
      fits(box, `${name} ${width} ${view}`);
    }
    orbit.resize(700, 900);
    fits(box, `${name} ${width} explicit resize`);
    assert.equal(orbit.getPose().aspect, 700 / 900);
    orbit.setPreset('front');
    orbit.resize(1600, 500);
    orbit.update(10);
    fits(box, `${name} ${width} resized transition`);
    const fitted = arm().length();
    for (let w = 400; w <= 1600; w += 8) orbit.resize(w, 500);
    assert.ok(Math.abs(arm().length() - fitted) < 1e-6, 'no drift');
    const { target } = orbit.getPose();
    const out = arm()
      .multiplyScalar(1.5)
      .add(new THREE.Vector3(...target));
    orbit.setPose(out.toArray(), target);
    orbit.resize(300, 500);
    const zoomed = arm().length();
    orbit.setPreset('front', true);
    assert.ok(Math.abs(zoomed / arm().length() - 1.5) < 1e-6, 'a user zoom stays');
  }
}
// A world keeps the stepped distance of the host, and empty bounds on an unmeasured host stay finite.
const world = new THREE.Box3().setFromArray([-20, 0, -20, 20, 8, 20]);
const diagonal = world.getSize(new THREE.Vector3()).length();
for (const width of [300, 500, 1100]) {
  host.clientWidth = width;
  orbit.frameBounds(world, { domain: 'world' });
  orbit.resize(900, 900);
  orbit.setPreset('front', true);
  const steps = width < 500 ? 2.85 : width < 600 ? 2.5 : 2.15;
  assert.ok(Math.abs(arm().length() / diagonal - steps / 2) < 1e-9, 'world distance');
}
host.clientWidth = host.clientHeight = 0;
orbit.frameBounds(new THREE.Box3());
orbit.resize(0, 0);
assert.ok(arm().length() > 0 && arm().toArray().every(Number.isFinite));
assert.equal(orbit.getPose().aspect, 320 / 280);
orbit.dispose();
