import assert from 'node:assert/strict';
import {
  IDENTITY_TRANSFORM,
  type BoneNode,
  type CubeFace,
  type CubeFaces,
  type CubeNode,
  type PlaneNode,
  type SceneNode,
  type TextureAsset,
  type Vec3,
} from '../../src';
import type { SceneGraph } from '../../src/model/scene';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { analyzeRasterStats } from '../../src/audit/raster/rasterStats';
import { createSceneProject } from '../helpers';

const EPS = 1e-9;
const TEX_ID = 'tex';

const assertClose = (actual: number, expected: number, label: string): void => {
  assert.ok(Math.abs(actual - expected) <= EPS, `${label}: expected ${expected}, got ${actual}`);
};

const makeTexture = (): TextureAsset => {
  const base = createSceneProject().textures['texture-base']!;
  return {
    ...base,
    id: TEX_ID,
    width: 64,
    height: 64,
    raster: { background: '#808080', backgroundAlpha: 255, canvasDetails: [] },
  };
};

const disabledFace = (): CubeFace => ({ enabled: false, textureId: null });
const uvFace = (w: number, h: number): CubeFace => ({
  enabled: true,
  textureId: TEX_ID,
  uv: [0, 0, w, h],
  rotation: 0,
});

const singleFaceCubeFaces = (w: number, h: number): CubeFaces => ({
  north: uvFace(w, h),
  south: disabledFace(),
  east: disabledFace(),
  west: disabledFace(),
  up: disabledFace(),
  down: disabledFace(),
});

const allCubeFaces = (w: number, h: number): CubeFaces => ({
  north: uvFace(w, h),
  south: uvFace(w, h),
  east: uvFace(w, h),
  west: uvFace(w, h),
  up: uvFace(w, h),
  down: uvFace(w, h),
});

const makeBone = (id: string, scale: Vec3, rotation: Vec3 = [0, 0, 0]): BoneNode => ({
  id,
  kind: 'bone',
  name: id,
  parentId: null,
  transform: { ...IDENTITY_TRANSFORM, scale, rotation },
  visible: true,
});

const makeCube = (
  id: string,
  parentId: string | null,
  size: Vec3,
  opts?: {
    readonly scale?: Vec3;
    readonly rotation?: Vec3;
    readonly allFaces?: boolean;
    readonly uvSize?: readonly [number, number];
  },
): CubeNode => {
  const [uvW, uvH] = opts?.uvSize ?? [8, 8];
  return {
    id,
    kind: 'cube',
    geometryMode: 'axis-box',
    name: id,
    parentId,
    transform: {
      ...IDENTITY_TRANSFORM,
      scale: opts?.scale ?? [1, 1, 1],
      rotation: opts?.rotation ?? [0, 0, 0],
    },
    visible: true,
    bounds: { from: [0, 0, 0], to: size },
    inflate: 0,
    mirror: false,
    boxUv: false,
    faces: opts?.allFaces ? allCubeFaces(uvW, uvH) : singleFaceCubeFaces(uvW, uvH),
  };
};

const makePlane = (
  id: string,
  parentId: string | null,
  width: number,
  height: number,
  opts?: { readonly scale?: Vec3; readonly rotation?: Vec3 },
): PlaneNode => ({
  id,
  kind: 'plane',
  name: id,
  parentId,
  transform: {
    ...IDENTITY_TRANSFORM,
    scale: opts?.scale ?? [1, 1, 1],
    rotation: opts?.rotation ?? [0, 0, 0],
  },
  visible: true,
  size: [width, height],
  basis: {
    normal: [0, 0, 1],
    uAxis: [1, 0, 0],
    vAxis: [0, 1, 0],
    orientation: 'normal',
  },
  sidedness: 'front',
  coverageId: `${id}-cov`,
  faces: { front: uvFace(8, 8), back: disabledFace() },
});

const runAudit = (nodes: readonly SceneNode[]) => {
  const textures: Readonly<Record<string, TextureAsset>> = { [TEX_ID]: makeTexture() };
  const nodeMap: Record<string, SceneNode> = {};
  const roots: string[] = [];
  for (const node of nodes) {
    nodeMap[node.id] = node;
    if (node.parentId === null) roots.push(node.id);
  }
  const graph: SceneGraph = { roots, nodes: nodeMap };
  const geom = analyzeSceneGeometry(graph, textures);
  const stats = analyzeRasterStats(geom, textures);
  return { geom, stats };
};

// 1. Unscaled fixtures retain existing PPU (1.0) and UV coverage behavior.
{
  const cubeRun = runAudit([makeCube('c', null, [8, 8, 8])]);
  assert.equal(cubeRun.geom.enabledFaces.length, 1);
  assertClose(cubeRun.geom.enabledFaces[0]!.worldArea, 64, 'unscaled cube area');
  assertClose(cubeRun.stats.meanPpu, 1.0, 'unscaled cube PPU');
  assertClose(cubeRun.stats.atlasUtilization, 64 / 4096, 'unscaled cube UV coverage');

  const planeRun = runAudit([makePlane('p', null, 8, 8)]);
  assert.equal(planeRun.geom.enabledFaces.length, 1);
  assertClose(planeRun.geom.enabledFaces[0]!.worldArea, 64, 'unscaled plane area');
  assertClose(planeRun.stats.meanPpu, 1.0, 'unscaled plane PPU');
}

// 2. Uniform node scaling (2x) quadruples face area and halves PPU for both solids and planes.
{
  const cubeRun = runAudit([makeCube('c', null, [8, 8, 8], { scale: [2, 2, 2] })]);
  assertClose(cubeRun.geom.enabledFaces[0]!.worldArea, 256, '2x node-scaled cube area');
  assertClose(cubeRun.stats.meanPpu, 0.5, '2x node-scaled cube PPU');

  const planeRun = runAudit([makePlane('p', null, 8, 8, { scale: [2, 2, 2] })]);
  assertClose(planeRun.geom.enabledFaces[0]!.worldArea, 256, '2x node-scaled plane area');
  assertClose(planeRun.stats.meanPpu, 0.5, '2x node-scaled plane PPU');
}

// 3. Uniform ancestor scaling halves PPU and quadruples face area weighting.
{
  const root = makeBone('root', [2, 2, 2]);
  const scaled = makeCube('scaled', 'root', [8, 8, 8]);
  const unscaled = makeCube('unscaled', null, [8, 8, 8]);
  const { geom, stats } = runAudit([root, scaled, unscaled]);
  const byNode = new Map(geom.enabledFaces.map((f) => [f.nodeId, f.worldArea]));
  assertClose(byNode.get('scaled')!, 256, 'ancestor-scaled cube area');
  assertClose(byNode.get('unscaled')!, 64, 'unscaled sibling cube area');
  // Weighted mean: (1.0 * 64 + 0.5 * 256) / (64 + 256) = 192 / 320 = 0.6
  assertClose(stats.meanPpu, 0.6, 'area-weighted meanPpu with 4x ancestor weight');
}

// 4. Nonuniform scaling on axis-aligned solid matches per-face world areas.
{
  const { geom } = runAudit([
    makeCube('box', null, [4, 6, 8], { scale: [2, 3, 0.5], allFaces: true }),
  ]);
  const byDir = new Map(geom.enabledFaces.map((f) => [f.direction, f.worldArea]));
  assertClose(byDir.get('north')!, 144, 'nonuniform north area (4*2 * 6*3)');
  assertClose(byDir.get('south')!, 144, 'nonuniform south area');
  assertClose(byDir.get('east')!, 72, 'nonuniform east area (8*0.5 * 6*3)');
  assertClose(byDir.get('west')!, 72, 'nonuniform west area');
  assertClose(byDir.get('up')!, 32, 'nonuniform up area (4*2 * 8*0.5)');
  assertClose(byDir.get('down')!, 32, 'nonuniform down area');
}

// 5. Rotated solid and plane under nonuniform ancestor scale use cross-product area (not edge product).
{
  const bone = makeBone('bone', [2, 1, 1]);
  const rotCube = makeCube('rot-cube', 'bone', [8, 8, 8], { rotation: [0, 0, 45] });
  const cubeRun = runAudit([bone, rotCube]);
  // In XY plane, 45deg rotation + [2,1,1] scale shears edges to length 4*sqrt(10),
  // so edge product is 160 while exact parallelogram area ||vx x vy|| is 64 * 2 = 128.
  assertClose(cubeRun.geom.enabledFaces[0]!.worldArea, 128, 'rotated nonuniform cube area');
  assertClose(cubeRun.stats.meanPpu, Math.sqrt(64 / 128), 'rotated nonuniform cube PPU');

  const planeBone = makeBone('pbone', [3, 1, 1]);
  const rotPlane = makePlane('rot-plane', 'pbone', 8, 4, { rotation: [0, 0, 45] });
  const planeRun = runAudit([planeBone, rotPlane]);
  // Original plane area 8*4 = 32, scaled by [3,1,1] in XY plane -> exact area 96.
  assertClose(planeRun.geom.enabledFaces[0]!.worldArea, 96, 'rotated nonuniform plane area');
  assertClose(planeRun.stats.meanPpu, Math.sqrt(64 / 96), 'rotated nonuniform plane PPU');
}

// 6. Degenerate zero-scale axis produces finite clamped PPU with zero worldArea.
{
  const { geom, stats } = runAudit([makeCube('flat', null, [8, 8, 8], { scale: [0, 1, 1] })]);
  assertClose(geom.enabledFaces[0]!.worldArea, 0, 'zero-scale face area');
  assertClose(stats.meanPpu, Math.sqrt(64 / 0.25), 'zero-scale face PPU clamped at 0.25');
}
