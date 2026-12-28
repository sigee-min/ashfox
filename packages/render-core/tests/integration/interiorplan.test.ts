import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as THREE from 'three';
import * as chrome from '../../../../packages/engine-core/tests/support/chromeHarness';
import { decodePngBytesRgba, packSurfaceAtlas } from '@ashfox/engine-core';
import { createObservationDiorama } from '../../src/diorama';
import { repoSource, testSurfaceCatalog } from '../../../engine-core/tests/support/look';
import { createPresetLookResolver } from '../../../../packages/engine-core/src/compiler/look/resolve';
import type { StructureObservationPayload } from '../../../../packages/render-core/src/glbStruct';
import {
  createInteriorCameraResolver,
  CUTAWAY_ELEVATION,
  frameAngles,
  planInteriorTiles,
} from '../../../../packages/render-core/src/observation/structCamera';
import { createOrbitController } from '../../../../packages/render-core/src/viewer/orbit';
import { computeSectionBounds } from '../../../../packages/render-core/src/viewer/sectionBounds';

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

test('diorama uploads the baked surface planes and releases each resource once', () => {
  const { size, playableMeta } = payload([]);
  for (const metallic of [0, 1]) {
    const surfaces = testSurfaceCatalog.surfaces.map((r) => ({
      ...r,
      value: { ...r.value, metallic },
    }));
    const release: (() => void)[] = [];
    const group = createObservationDiorama(surfaces, size, false, playableMeta, false, release);
    const mat = (group.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    const bake = packSurfaceAtlas([surfaces.find((r) => r.value.tiles.includes('grass_top'))!]);
    assert.equal(mat.metalnessMap, mat.roughnessMap);
    assert.equal(mat.aoMap, mat.roughnessMap);
    assert.deepEqual([mat.metalness, mat.roughness, mat.normalScale.y], [1, 1, -1]);
    const maps = [mat.map, mat.roughnessMap, mat.normalMap] as THREE.DataTexture[];
    const planes = [bake.baseColorPng, bake.metallicRoughnessPng, bake.normalPng];
    maps.forEach((map, i) => {
      assert.equal(map.channel, 0);
      assert.equal(map.colorSpace, i ? THREE.NoColorSpace : THREE.SRGBColorSpace);
      assert.deepEqual(map.image.data, decodePngBytesRgba(planes[i]!.bytes)!.rgba);
    });
    const disposed: unknown[] = [];
    for (const resource of [mat, ...maps])
      resource.addEventListener('dispose', () => disposed.push(resource));
    release.forEach((dispose) => dispose());
    assert.deepEqual(new Set(disposed), new Set([mat, ...maps]));
    assert.equal(disposed.length, 4);
  }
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
const framed = (eye: THREE.PerspectiveCamera, { min, max }: THREE.Box3, label: string) => {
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
const fits = (box: THREE.Box3, label: string) => {
  const { position, target, fov, near, far, aspect } = orbit.getPose();
  const eye = new THREE.PerspectiveCamera(fov, aspect, near, far);
  eye.position.set(...position);
  eye.lookAt(...target);
  framed(eye, box, label);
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
// A storey frames from its floor to its cut; the roof above and the base below take no part.
const slab = (x: number, y: number, z: number, w: number, h: number, d: number) =>
  new THREE.Mesh(new THREE.BoxGeometry(w, h, d).translate(x + w / 2, y + h / 2, z + d / 2));
for (const [name, floorY, cutY, x, z, w, d, width, height] of [
  ['tall observatory', 20, 23, -4, -4, 8, 8, 300, 600],
  ['upper room off the center', 6, 9, 10, -14, 5, 4, 500, 500],
  ['low user structure', 1, 3, -2, -2, 4, 3, 1100, 500],
] as const) {
  const roof = slab(-8, cutY, -8, 16, 12, 16);
  const base = slab(-20, -1, -20, 40, 1, 40);
  const asset = new THREE.Group().add(base, slab(x, floorY, z, w, cutY - floorY, d), roof);
  const storey = computeSectionBounds(asset, floorY, cutY);
  const corners = [...storey.min.toArray(), ...storey.max.toArray()];
  assert.deepEqual(corners, [x, floorY, z, x + w, cutY, z + d], name);
  Object.assign(host, { clientWidth: width, clientHeight: height });
  orbit.frameBounds(new THREE.Box3().setFromObject(asset));
  const outside = new THREE.Vector3(...orbit.getPose().position);
  orbit.frameSection(storey);
  fits(storey, `${name} storey`);
  const capture = new THREE.PerspectiveCamera(50, width / height);
  frameAngles(capture, storey, 35, CUTAWAY_ELEVATION, 1);
  framed(capture, storey, `${name} capture`);
  orbit.frameSection(null);
  assert.ok(outside.distanceTo(new THREE.Vector3(...orbit.getPose().position)) < 1e-6, name);
}
host.clientWidth = host.clientHeight = 0;
orbit.frameBounds(new THREE.Box3());
orbit.resize(0, 0);
assert.ok(arm().length() > 0 && arm().toArray().every(Number.isFinite));
assert.equal(orbit.getPose().aspect, 320 / 280);
orbit.dispose();

// Linear scene light of an enclosed capture, from a locked camera in a 4 x 3 x 4 block room.
const ROOM = `
import * as THREE from 'three';
import { createStudioEnvironment } from '../../src/viewportEnvironment';
import { prepareAshfoxTemplate } from '../../../library/sdk/three/adapters/v185';
export async function run({ look, cases }) {
  const renderer = new THREE.WebGLRenderer();
  renderer.setSize(96, 64, false);
  // One studio for every case: the sky is baked once, the probes once per room.
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(80, 1.5, 0.05, 50);
  camera.position.set(0, 2.6, 0.9);
  camera.lookAt(0, 1, -0.8);
  const options = { look, quality: 'high', backdrop: 'sky', enclosed: true };
  const studio = createStudioEnvironment(renderer, scene, camera, options);
  const rooms = cases.map(([board, lamp, far = [], effect]) => {
    const root = new THREE.Group();
    const stone = new THREE.MeshStandardMaterial({ color: '#b0b0b0' });
    // Size and centre of the shell around a 2 x 1 window in the north wall; the board fills it.
    const shell = [[4, 1, 4, 0, 0.5, 0], [4, 1, 4, 0, 3.5, 0], [1, 2, 4, -1.5, 2, 0],
      [1, 2, 4, 1.5, 2, 0], [2, 2, 1, 0, 2, 1.5], [2, 1, 1, 0, 1.5, -1.5]];
    for (const [w, h, d, x, y, z] of board ? [...shell, [2, 1, 1, 0, 2.5, -1.5], ...far] : shell) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), stone);
      mesh.position.set(x, y, z);
      mesh.receiveShadow = true;
      root.add(mesh);
    }
    const emitter = new THREE.PointLight('#ffb46b', lamp);
    if (effect) {
      const glow = new THREE.MeshBasicMaterial({
        color: 0x00ffff, opacity: 0.5,
      });
      glow.userData.ashfoxBlendMode = effect;
      const layer = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), glow);
      layer.position.set(0, 2, 0);
      prepareAshfoxTemplate(layer);
      root.add(layer);
    }
    emitter.position.set(0, 2.7, 0.3);
    root.add(emitter);
    scene.add(root);
    studio.prepare(root);
    // The full-size target the scene is drawn into holds it before exposure and tone mapping.
    let target;
    const draw = renderer.render.bind(renderer);
    renderer.render = (drawn, view) => {
      const into = renderer.getRenderTarget();
      if (drawn === scene && into?.width === 96) target = into;
      draw(drawn, view);
    };
    studio.render(camera);
    renderer.render = draw;
    const half = new Uint16Array(96 * 64 * 4);
    renderer.readRenderTargetPixels(target, 0, 0, 96, 64, half);
    scene.remove(root);
    const green = Array.from({ length: 96 * 64 }, (_, i) =>
      THREE.DataUtils.fromHalfFloat(half[i * 4 + 1]));
    const probes = scene.children.find((child) => child.isLightProbeGrid).boundingBox;
    const lit = { peak: Math.max(...green), mean: green.reduce((a, b) => a + b, 0) / green.length };
    const alpha = green.map((_, i) => THREE.DataUtils.fromHalfFloat(half[i * 4 + 3]));
    return { ...lit, alpha: Math.max(...alpha), covered: probes.containsBox(new THREE.Box3().setFromObject(root)) };
  });
  studio.dispose();
  return rooms;
}
`;

after(chrome.closeSharedChrome);

test('a sealed room is dark; an opening or an emitter lights it', async () => {
  const look = createPresetLookResolver('room.ashfox', repoSource())('sunlit_voxel');
  // Window boarded, lamp candela, far boxes: fractional bounds that need 3 block probe spacing.
  const cases = [
    [true, 0],
    [false, 0],
    [true, 20],
    [true, 0, [[1, 1, 1, 6.8, 9.1, 7.2]]],
    [true, 0, [], 'additive'],
    [true, 0, [], 'blend'],
  ];
  type Light = { peak: number; mean: number; covered: boolean; alpha: number };
  const [sealed, opened, lamplit, wide, glow, surface] = await chrome.runBrowserModule<
    Light[],
    object
  >(ROOM, { look, cases }, __dirname);
  assert.ok(wide!.covered, 'the probe volume holds every corner of the bounds');
  assert.ok(
    glow!.peak === 2 && glow!.alpha === 1 && surface!.peak === 0.5 && surface!.alpha === 1,
    'half coverage over an opaque wall preserves HDR emission and ordinary surface colour',
  );
  // A boarded window with the lamp out is the control of both pairs.
  assert.ok(sealed!.peak < opened!.peak / 100, `opening: ${sealed!.peak} ${opened!.peak}`);
  assert.ok(sealed!.mean < lamplit!.mean / 100, `emitter: ${sealed!.mean} ${lamplit!.mean}`);
});
