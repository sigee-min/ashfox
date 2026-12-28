import { FrameBatches } from './frameBatches';
import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import * as THREE from 'three';

import { collectStructureCutBands } from '@ashfox/engine-core';
import { applyEyeLevelCamera } from '../cameraPresets';
import { createCaptureSurface, disposeCaptureSurface, resetCaptureView } from '../captureSurface';
import {
  buildStructureScene,
  needsStructureClipPlane,
  resolveStructureSceneSource,
  type StructureObservationPayload,
  type StructureObservationSlice,
  type StructureSceneBuildOptions,
  type StructureSceneHandle,
} from '../glbStruct';
import { computeSectionBounds } from '../viewer/sectionBounds';
import { createStudioEnvironment } from '../viewportEnvironment';
import type { StudioView } from './contract';
import { GifFrameRecorder } from '../capture/gifRecorder';
import { planReplayFrames } from '../capture/replayTiming';
import { createCanvas2d, drawSheetDividers, drawTileLabel, fillBackground } from './modelRender';
import {
  createInteriorCameraResolver,
  CUTAWAY_ELEVATION,
  detectFrontAzimuth,
  frameAngles,
  planInteriorTiles,
  resolveSingleAngles,
  tileSpecs,
} from './structCamera';

type SheetTileConfig = StructureSceneBuildOptions & {
  readonly label: string;
  readonly positionCamera: (
    bounds: THREE.Box3,
    camera: THREE.PerspectiveCamera,
    root: THREE.Group,
  ) => THREE.Vector3;
};

type SceneCacheEntry = {
  readonly opts: StructureSceneBuildOptions;
  readonly handle: StructureSceneHandle;
};

const sameSceneOptions = (a: StructureSceneBuildOptions, b: StructureSceneBuildOptions): boolean =>
  a.glb === b.glb &&
  a.bakedCutawayY === b.bakedCutawayY &&
  a.clipY === b.clipY &&
  (a.twilight ?? false) === (b.twilight ?? false) &&
  a.dioramaBase === b.dioramaBase;

/** The storey under a cut: from its floor slab up to the cut plane. */
const storeyBounds = (
  payload: StructureObservationPayload,
  root: THREE.Object3D,
  cutY: number,
): THREE.Box3 => {
  const floorY = Math.max(0, ...payload.floors.map((f) => f.y).filter((y) => y < cutY));
  return computeSectionBounds(root, floorY, cutY);
};

interface SheetPlan {
  readonly cols: number;
  readonly rows: number;
  readonly tiles: readonly SheetTileConfig[];
  readonly sheetBg?: string;
}

const cutawaySheet = (payload: StructureObservationPayload, v: StudioView): SheetPlan => {
  const slices: readonly StructureObservationSlice[] =
    payload.cutSlices && payload.cutSlices.length > 0
      ? payload.cutSlices
      : collectStructureCutBands(payload.floors, payload.size[1]);
  const tiles: SheetTileConfig[] = slices.map((s) => ({
    label: s.label,
    ...(s.glb !== undefined
      ? {
          glb: s.glb,
          ...(s.bakedCutawayY !== undefined ? { bakedCutawayY: s.bakedCutawayY } : {}),
        }
      : {}),
    clipY: s.cutY,
    positionCamera: (_b, cam, root) =>
      frameAngles(cam, storeyBounds(payload, root, s.cutY), 35, CUTAWAY_ELEVATION, v.zoom),
  }));
  if (tiles.length === 3) {
    tiles.push({
      label: 'ISOMETRIC OVERVIEW',
      dioramaBase: false,
      positionCamera: (b, cam) => frameAngles(cam, b, -135, 24, v.zoom),
    });
  }
  return {
    cols: 2,
    rows: Math.max(1, Math.ceil(tiles.length / 2)),
    tiles,
    sheetBg: v.background === 'environment' ? '#131924' : v.background,
  };
};

const buildSheetPlan = (payload: StructureObservationPayload, v: StudioView): SheetPlan => {
  if (v.sheet === 'exterior' || v.sheet === 'turnaround') {
    const isExt = v.sheet === 'exterior';
    return {
      cols: 2,
      rows: isExt ? 3 : 2,
      tiles: tileSpecs(detectFrontAzimuth(payload), v.sheet).map((spec) => ({
        label: spec.label,
        twilight: spec.twilight,
        positionCamera: (bounds, cam) =>
          frameAngles(cam, bounds, spec.azimuth, spec.elevation, v.zoom),
      })),
    };
  }
  if (v.sheet === 'cutaway') return cutawaySheet(payload, v);
  if (v.sheet === 'interior') {
    const fov = v.resolvedCamera?.fov ?? 65;
    let resolveCamera: ReturnType<typeof createInteriorCameraResolver> | undefined;
    const tiles: SheetTileConfig[] = planInteriorTiles(payload).map((tile) => ({
      label: tile.label,
      dioramaBase: false,
      positionCamera: (_b, camera, root) => {
        resolveCamera ??= createInteriorCameraResolver(root, payload);
        const { eye, lookAt } = resolveCamera(tile);
        applyEyeLevelCamera(camera, eye, lookAt, fov);
        return new THREE.Vector3(...lookAt);
      },
    }));
    const cols = tiles.length === 1 ? 1 : 2;
    return { cols, rows: Math.max(1, Math.ceil(tiles.length / cols)), tiles };
  }
  const [az, el] = resolveSingleAngles(payload, v);
  return {
    cols: 1,
    rows: 1,
    tiles: [
      {
        label: '',
        clipY: v.cutaway,
        ...(el < 0 ? { dioramaBase: false } : {}),
        positionCamera: (b, cam, root) => {
          const box = v.cutaway === undefined ? b : storeyBounds(payload, root, v.cutaway);
          return frameAngles(cam, box, az, el, v.zoom);
        },
      },
    ],
  };
};

/** Captures single-view or 3-mode architectural sheets for structures. */
export const captureStructureObservation = async (
  payload: StructureObservationPayload,
  v: StudioView,
): Promise<FrameBatches> => {
  const { cols, rows, tiles, sheetBg } = buildSheetPlan(payload, v);
  const tileW = Math.max(16, Math.floor(v.width / cols));
  const tileH = Math.max(16, Math.floor(v.height / rows));
  const sheetCanvas = createCanvas2d(v.width, v.height);
  const bg = v.background === 'environment' ? 'transparent' : v.background;
  fillBackground(sheetCanvas.context, v.width, v.height, sheetBg ?? bg);
  const surface = createCaptureSurface({
    width: tileW,
    height: tileH,
    cameraMode: 'perspective',
    studio: { ...v.studio, enclosed: true },
    forward: 'north',
  });
  const tileCanvas = createCanvas2d(tileW, tileH);
  const sceneCache: SceneCacheEntry[] = [];
  const frame = new FrameBatches(surface.renderer, sheetCanvas.canvas, () => {
    for (const entry of sceneCache) entry.handle.dispose();
    disposeCaptureSurface(surface);
  });
  return frame.submit(async () => {
    for (let idx = 0; idx < cols * rows; idx += 1) {
      const tile = tiles[idx];
      if (!tile) continue;
      if (idx > 0)
        resetCaptureView(surface, { width: tileW, height: tileH }, v.studio.resolvedCamera);
      const resolved = resolveStructureSceneSource(payload, tile);
      surface.renderer.localClippingEnabled = needsStructureClipPlane(resolved);
      const cacheOpts: StructureSceneBuildOptions = {
        ...tile,
        glb: resolved.glb,
        bakedCutawayY: resolved.bakedCutawayY,
        clipY: resolved.clipY,
      };
      let hit = sceneCache.find((entry) => sameSceneOptions(entry.opts, cacheOpts));
      if (!hit) {
        hit = { opts: cacheOpts, handle: await buildStructureScene(payload, cacheOpts) };
        sceneCache.push(hit);
      }
      if (tile.twilight) {
        if (!v.twilight) throw new Error('Missing twilight look');
        surface.environment.dispose();
        surface.environment = createStudioEnvironment(
          surface.renderer,
          surface.scene,
          surface.camera,
          { ...v.studio, look: v.twilight, enclosed: true },
        );
      }
      surface.scene.add(hit.handle.root);
      try {
        surface.environment.prepare(hit.handle.root);
        const target = tile.positionCamera(hit.handle.bounds, surface.camera, hit.handle.root);
        surface.environment.render(surface.camera, 0, target);
        fillBackground(tileCanvas.context, tileW, tileH, bg);
        tileCanvas.context.drawImage(surface.renderCanvas, 0, 0);
      } finally {
        surface.scene.remove(hit.handle.root);
      }
      const dx = (idx % cols) * tileW;
      const dy = Math.floor(idx / cols) * tileH;
      sheetCanvas.context.drawImage(tileCanvas.canvas, dx, dy);
      if (tile.label.length > 0) drawTileLabel(sheetCanvas.context, tile.label, dx, dy, 0.82);
    }
    drawSheetDividers(sheetCanvas.context, v.width, v.height, cols, rows, tileW, tileH);
  });
};

/** Renders structure turntable or build-reveal GIF directly from bakedMesh. */
export const captureStructureGif = async (
  payload: StructureObservationPayload,
  v: StudioView,
): Promise<{ mime: string; data: string }> => {
  const plan = planReplayFrames(v.duration ?? 3, v.fps);
  if (plan.frames > 300 || plan.frames * v.width * v.height > 100000000)
    throw new Error('Replay exceeds 300 frames or 100 million pixels');
  const resolved = resolveStructureSceneSource(payload, { clipY: v.cutaway });
  const handle = await buildStructureScene(payload, resolved);
  const surface = createCaptureSurface({
    width: v.width,
    height: v.height,
    cameraMode: 'perspective',
    studio: { ...v.studio, enclosed: true },
    forward: 'north',
  });
  const output = createCanvas2d(v.width, v.height);
  try {
    surface.scene.add(handle.root);
    surface.environment.prepare(handle.root);
    let clipPlane: THREE.Plane | null = null;
    if (v.mode === 'build' && v.cutaway === undefined) {
      clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1);
      surface.renderer.localClippingEnabled = true;
      handle.root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) if (mat) mat.clippingPlanes = [clipPlane];
      });
    } else {
      surface.renderer.localClippingEnabled = needsStructureClipPlane(resolved);
    }
    const [baseAz, el] = resolveSingleAngles(payload, v);
    const bg = v.background === 'environment' ? 'transparent' : v.background;
    const recorder = new GifFrameRecorder({ width: v.width, height: v.height });
    const subject =
      v.cutaway === undefined ? handle.bounds : storeyBounds(payload, handle.root, v.cutaway);
    for (let i = 0; i < plan.frames; i += 1) {
      if (clipPlane) clipPlane.constant = 1 + (payload.size[1] * (i + 1)) / plan.frames;
      const target = frameAngles(
        surface.camera,
        subject,
        baseAz + (360 * i) / plan.frames,
        el,
        v.zoom,
      );
      surface.environment.render(surface.camera, 0, target);
      fillBackground(output.context, v.width, v.height, bg);
      output.context.drawImage(surface.renderCanvas, 0, 0);
      recorder.addFrame(output.context, plan.delaysMs[i]!);
    }
    return { mime: 'image/gif', data: encodeBase64Bytes(recorder.finish()) };
  } finally {
    surface.scene.remove(handle.root);
    handle.dispose();
    disposeCaptureSurface(surface);
  }
};
