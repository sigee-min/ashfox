import * as THREE from 'three';

import { compareText } from '@ashfox/internal-contracts';
import type { StructureObservationPayload } from '../glbStruct';
import { fitBoxDistance } from '../viewer/orbit';
import type { ViewOptions } from './contract';

interface InteriorCameraSpec {
  readonly eye: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
}

type InteriorRoom = StructureObservationPayload['rooms'][number];
type InteriorTilePlan =
  | {
      readonly kind: 'room' | 'threshold';
      readonly label: string;
      readonly room: InteriorRoom;
    }
  | {
      readonly kind: 'fallback';
      readonly label: string;
      readonly camera: InteriorCameraSpec;
    };

interface ExteriorTileSpec {
  readonly label: string;
  readonly azimuth: number;
  readonly elevation: number;
  readonly twilight: boolean;
}

export const CUTAWAY_ELEVATION = 58;
const THRESHOLD_LABEL = 'THRESHOLD / HERO';
const FRONT_AZIMUTH: Readonly<Record<string, number>> = {
  east: 90,
  west: -90,
  north: 0,
  south: 180,
};

export const detectFrontAzimuth = (payload: StructureObservationPayload): number => {
  const entrySocket = payload.playableMeta.sockets.find((s) => s.schema === 'std.entry');
  const door = payload.playableMeta.interactables.find((i) => i.kind === 'door');
  return FRONT_AZIMUTH[entrySocket?.normal ?? door?.facing ?? 'south'] ?? 180;
};

export const tileSpecs = (
  frontAz: number,
  mode: 'exterior' | 'turnaround',
): readonly ExteriorTileSpec[] =>
  mode === 'exterior'
    ? [
        { label: 'HERO SW', azimuth: -135, elevation: 26, twilight: false },
        { label: 'HERO NE', azimuth: 45, elevation: 26, twilight: false },
        { label: 'FRONT', azimuth: frontAz, elevation: 6, twilight: false },
        { label: 'LEFT', azimuth: frontAz - 90, elevation: 6, twilight: false },
        {
          label: 'RIGHT',
          azimuth: frontAz + 90,
          elevation: 6,
          twilight: false,
        },
        {
          label: 'TWILIGHT',
          azimuth: frontAz - 40,
          elevation: 24,
          twilight: true,
        },
      ]
    : [
        { label: 'FRONT', azimuth: frontAz, elevation: 12, twilight: false },
        { label: '3/4', azimuth: 45, elevation: 22, twilight: false },
        {
          label: 'SIDE',
          azimuth: frontAz - 90,
          elevation: 12,
          twilight: false,
        },
        {
          label: 'BACK',
          azimuth: frontAz + 180,
          elevation: 12,
          twilight: false,
        },
      ];

const roomWorldBounds = (payload: StructureObservationPayload, room: InteriorRoom) => {
  const [w, _h, d] = payload.size;
  return {
    minX: room.from[0] + 1 - w / 2,
    maxX: room.to[0] - w / 2,
    minY: room.from[1] + 1,
    maxY: room.to[1],
    minZ: room.from[2] + 1 - d / 2,
    maxZ: room.to[2] - d / 2,
  };
};

type WorldBox = ReturnType<typeof roomWorldBounds>;

const insideBox = (p: readonly [number, number, number], b: WorldBox): boolean =>
  p[0] >= b.minX - 0.5 &&
  p[0] <= b.maxX + 0.5 &&
  p[1] >= b.minY - 0.5 &&
  p[1] <= b.maxY + 0.5 &&
  p[2] >= b.minZ - 0.5 &&
  p[2] <= b.maxZ + 0.5;

/** Stands `camera` at these angles where `box` fills the frame; returns the point looked at. */
export const frameAngles = (
  camera: THREE.PerspectiveCamera,
  box: THREE.Box3,
  azimuth: number,
  elevation: number,
  zoom: number,
): THREE.Vector3 => {
  const target = box.getCenter(new THREE.Vector3());
  const az = THREE.MathUtils.degToRad(azimuth);
  const el = THREE.MathUtils.degToRad(elevation);
  const arm = new THREE.Vector3(
    Math.sin(az) * Math.cos(el),
    Math.sin(el),
    -Math.cos(az) * Math.cos(el),
  );
  camera.up.set(0, 1, 0);
  camera.near = 0.1;
  const distance = fitBoxDistance(camera, box, target, arm) / zoom;
  camera.far = Math.max(camera.far, Math.ceil(distance * 4), 256);
  camera.position.copy(target).addScaledVector(arm, distance);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  return target;
};

const scoreCameraRayClearance = (
  raycaster: THREE.Raycaster,
  meshes: readonly THREE.Object3D[],
  eye: readonly [number, number, number],
  lookAt: readonly [number, number, number],
): number => {
  const origin = new THREE.Vector3(...eye);
  const toTarget = new THREE.Vector3(...lookAt).sub(origin);
  const dist = toTarget.length();
  if (dist < 0.8) return -1;
  const fwd = toTarget.divideScalar(dist);
  raycaster.set(origin, fwd);
  raycaster.far = dist * 0.92;
  const hits = raycaster.intersectObjects(meshes as THREE.Object3D[], false);
  if (hits.length > 0 && hits[0]!.distance < dist * 0.72) return -1;
  const side = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
  let minSideDist = dist;
  for (const ang of [-0.28, 0.28, -0.5, 0.5]) {
    raycaster.set(origin, fwd.clone().addScaledVector(side, ang).normalize());
    raycaster.far = 2.0;
    const sh = raycaster.intersectObjects(meshes as THREE.Object3D[], false);
    if (sh.length > 0) minSideDist = Math.min(minSideDist, sh[0]!.distance);
  }
  return minSideDist < 0.32 ? -1 : dist + minSideDist * 1.5;
};

const pickClearRoomCamera = (
  raycaster: THREE.Raycaster,
  meshes: readonly THREE.Object3D[],
  payload: StructureObservationPayload,
  room: InteriorRoom,
): InteriorCameraSpec => {
  const b = roomWorldBounds(payload, room);
  const [cx, cz] = [(b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2];
  const item = payload.playableMeta.interactables.find(
    (i) => i.kind !== 'door' && insideBox(i.position, b),
  );
  const light = !item
    ? payload.playableMeta.lights.find((l) => insideBox(l.position, b))
    : undefined;
  const focal: readonly [number, number, number] = item
    ? [item.position[0], Math.min(b.maxY - 0.4, b.minY + 1.2), item.position[2]]
    : light
      ? [light.position[0], Math.min(b.maxY - 0.4, b.minY + 1.35), light.position[2]]
      : [cx, Math.min(b.maxY - 0.4, b.minY + 1.35), cz];
  const dx = cx - focal[0];
  const dz = cz - focal[2];
  const pull = Math.hypot(dx, dz) > 0.25 ? 0.44 : 0;
  const inX = Math.min(1.1, Math.max(0.65, (b.maxX - b.minX) * 0.24));
  const inZ = Math.min(1.1, Math.max(0.65, (b.maxZ - b.minZ) * 0.24));
  const fallback: InteriorCameraSpec = {
    eye: [
      THREE.MathUtils.clamp(cx + dx * pull, b.minX + inX, b.maxX - inX),
      Math.min(b.maxY - 0.35, b.minY + 1.65),
      THREE.MathUtils.clamp(cz + dz * pull, b.minZ + inZ, b.maxZ - inZ),
    ],
    lookAt: focal,
  };
  if (meshes.length === 0) return fallback;
  const cX = Math.min(0.95, Math.max(0.45, (b.maxX - b.minX) * 0.16));
  const cZ = Math.min(0.95, Math.max(0.45, (b.maxZ - b.minZ) * 0.16));
  const [x0, x1, z0, z1] = [b.minX + cX, b.maxX - cX, b.minZ + cZ, b.maxZ - cZ];
  const eyeY = Math.min(b.maxY - 0.35, b.minY + 1.55);
  const look: readonly [number, number, number] = [cx, Math.min(b.maxY - 0.45, b.minY + 1.25), cz];
  const pts: readonly (readonly [number, number])[] = [
    [x0, z1],
    [x1, z1],
    [x0, z0],
    [x1, z0],
    [cx, z1],
    [x1, cz],
    [x0, cz],
    [cx, z0],
  ];
  const candidates: readonly InteriorCameraSpec[] = [
    fallback,
    ...pts.map(([ex, ez]) => ({
      eye: [ex, eyeY, ez] as const,
      lookAt: fallback.lookAt,
    })),
    ...pts.slice(0, 4).map(([ex, ez]) => ({ eye: [ex, eyeY, ez] as const, lookAt: look })),
  ];
  let bestCam = fallback;
  let bestScore = -1;
  for (const cand of candidates) {
    const score = scoreCameraRayClearance(raycaster, meshes, cand.eye, cand.lookAt);
    if (score > bestScore) {
      bestScore = score;
      bestCam = cand;
    }
  }
  return bestCam;
};

export const planInteriorTiles = (
  payload: StructureObservationPayload,
): readonly InteriorTilePlan[] => {
  const rooms = payload.rooms
    .filter((room) => room.enclosed && room.kind !== 'courtyard')
    .sort(
      (a, b) =>
        (b.to[0] - b.from[0]) * (b.to[2] - b.from[2]) -
          (a.to[0] - a.from[0]) * (a.to[2] - a.from[2]) || compareText(a.name, b.name),
    )
    .slice(0, 4);
  const primary = rooms[0];
  if (!primary) {
    const [w, h, d] = payload.size;
    const nav = payload.playableMeta.navigation.floorLevels;
    const levels =
      payload.floors.length > 0
        ? payload.floors.map((f) => f.y + 1)
        : nav.length > 0
          ? nav.map((y) => Math.max(1, y))
          : h >= 14
            ? [1, 6]
            : [1];
    const tiles: InteriorTilePlan[] = levels.slice(0, 4).map((floorY, idx) => ({
      kind: 'fallback',
      label: `ROOM ${idx + 1}`,
      camera: {
        eye: [-w * 0.16, Math.min(h - 1.2, floorY + 1.6), d * 0.16],
        lookAt: [w * 0.15, Math.min(h - 1.3, floorY + 1.35), -d * 0.18],
      },
    }));
    if (tiles.length !== 3) return tiles;
    const y0 = levels[0] ?? 1;
    return [
      ...tiles,
      {
        kind: 'fallback',
        label: THRESHOLD_LABEL,
        camera: {
          eye: [w * 0.16, Math.min(h - 1.2, y0 + 1.6), -d * 0.16],
          lookAt: [-w * 0.14, Math.min(h - 1.3, y0 + 1.35), d * 0.14],
        },
      },
    ];
  }
  const tiles: InteriorTilePlan[] = rooms.map((room) => ({
    kind: 'room',
    label: room.name.toUpperCase(),
    room,
  }));
  if (tiles.length === 3) tiles.push({ kind: 'threshold', label: THRESHOLD_LABEL, room: primary });
  return tiles;
};

export const createInteriorCameraResolver = (
  root: THREE.Group,
  payload: StructureObservationPayload,
): ((tile: InteriorTilePlan) => InteriorCameraSpec) => {
  const raycaster = new THREE.Raycaster();
  const roomCameras = new Map<InteriorRoom, InteriorCameraSpec>();
  let solidMeshes: readonly THREE.Object3D[] | undefined;
  return (tile) => {
    if (tile.kind === 'fallback') return tile.camera;
    if (!solidMeshes) {
      const meshes: THREE.Object3D[] = [];
      root.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.userData?.ashfoxLayer !== 'translucent')
          meshes.push(obj);
      });
      solidMeshes = meshes;
    }
    let roomCamera = roomCameras.get(tile.room);
    if (!roomCamera) {
      roomCamera = pickClearRoomCamera(raycaster, solidMeshes, payload, tile.room);
      roomCameras.set(tile.room, roomCamera);
    }
    if (tile.kind === 'room') return roomCamera;
    const b = roomWorldBounds(payload, tile.room);
    const [cx, cz] = [(b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2];
    const inX = Math.min(1.15, Math.max(0.7, (b.maxX - b.minX) * 0.25));
    const inZ = Math.min(1.15, Math.max(0.7, (b.maxZ - b.minZ) * 0.25));
    const hero: InteriorCameraSpec = {
      eye: [
        THREE.MathUtils.clamp(cx * 2 - roomCamera.eye[0], b.minX + inX, b.maxX - inX),
        Math.min(b.maxY - 0.35, b.minY + 1.65),
        THREE.MathUtils.clamp(cz * 2 - roomCamera.eye[2], b.minZ + inZ, b.maxZ - inZ),
      ],
      lookAt: [cx, Math.min(b.maxY - 0.4, b.minY + 1.35), cz],
    };
    return scoreCameraRayClearance(raycaster, solidMeshes, hero.eye, hero.lookAt) >= 0
      ? hero
      : roomCamera;
  };
};

export const resolveSingleAngles = (
  payload: StructureObservationPayload,
  v: ViewOptions,
): readonly [azimuth: number, elevation: number] => {
  const isTop = v.camera === 'top';
  // A section looks into its storey from above, like the cutaway sheet.
  const side = v.cutaway === undefined ? 22 : CUTAWAY_ELEVATION;
  const el = v.elevation ?? (isTop ? 88 : v.camera === 'bottom' ? -88 : side);
  if (v.azimuth !== undefined) return [v.azimuth, el];
  if (v.camera === 'front') return [detectFrontAzimuth(payload), el];
  if (v.camera === 'back') return [detectFrontAzimuth(payload) + 180, el];
  if (v.camera === 'left') return [detectFrontAzimuth(payload) - 90, el];
  if (v.camera === 'right') return [detectFrontAzimuth(payload) + 90, el];
  return [isTop ? 0 : 45, el];
};
