import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { createLazyValue } from '../../../lazy';
import { add3, cross3, scale3, sub3 } from '../../../math/vec3';
import { cylinderTexelToLocal } from '../../../model/cylinderLayout';
import type { Vec3 } from '../../../model/identity';
import type { ChartAuthoringTelemetry, GrainMode } from '../../../model/telemetry';
import type {
  TextureAlphaMask,
  TextureCanvasDetail,
  TexturePbrMapRaster,
  TexturePbrMaterial,
} from '../../../model/texture';
import { canonicalRotatePoint } from '../../../model/transform';
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureGrain,
} from '../../../project/program/syntax/contract';
import { PBR_KEYS, PBR_PROPERTY } from '../../../project/program/syntax/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import type { SourceSpan } from '../../../project/source/contract';
import { publishReadonly } from '../../../readonlyBuffer';
import {
  applyCurvaturePbr,
  bakeChartCurvatureMask,
  type ChartCurvatureMask,
} from '../../../textures/curvature';
import { MAX_TEXTURE_WORK } from '../../../textures/limits';
import { synthesizeNormalMapRgba, type NormalRegionBounds } from '../../../textures/normalMap';
import { relativeLuminance } from '../../../textures/oklch';
import { modelSurfaceField, modelSurfaceRoughness } from '../../../textures/surface/surfaceField';
import type {
  InstantiatedAssetIr,
  InstantiatedGeometryNode,
  InstantiatedGeometryProperty,
} from './ir';
import {
  applyAoToGrid,
  applyBorderPattern,
  applyEdgePattern,
  applyFaceFill,
  applyGradientPattern,
  applyGrainModes,
  applyPattern,
  applyStripePattern,
  applyVoxelTone,
  boxSurfacePoint,
  copyMirroredFace,
  createAtlasLayers,
  createPaintGridFactory,
  fill,
  gridDetails,
  hashText,
  maskFor,
  paint,
  properties,
  propertyIssue,
  readBoundedRatio,
  readGrainModeProperty,
  readInteger,
  readRole,
  roleId,
  sampleBudget,
  stampUse,
  type AssetTextureChartPlan,
  type AtlasLayers,
  type BoneTransform,
  type EmitDetail,
  type FaceDirection,
  type PaintGrid,
  type PaintGridFactory,
  type PaintTone,
  type PaletteRole,
  type PatternSettings,
  type PlaneBasisSpec,
  type SceneObb,
  type TextureExpressionContext,
  type TextureRegion,
  type TextureReporter,
  type TextureSceneContext,
  type TextureStamp,
} from './textureRaster';

// ── Prepared chart & texture contracts ───────────────────────────────────────────────────────

export interface ChartPbrSettings {
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength?: number;
  readonly edgeWear: number;
}

export const DEFAULT_CHART_PBR: ChartPbrSettings = Object.freeze({
  roughness: 0.88,
  metallic: 0.0,
  roughnessVariation: 0.0,
  edgeWear: 0.0,
});

export interface PreparedChart {
  readonly paintKey: string;
  readonly fillRole: string;
  readonly chart: ProgramTextureChart;
  readonly abiWidth: number;
  readonly abiHeight: number;
  readonly origin: readonly [number, number];
  readonly autoPacked: boolean;
  readonly regions: readonly TextureRegion[];
  readonly coverage: string | null;
  readonly pbr: ChartPbrSettings;
  readonly surfaceRole?: string;
}

export interface PreparedTexture {
  readonly width: number;
  readonly height: number;
  readonly declaredAtlas: readonly [number, number] | null;
  readonly autoPacked: boolean;
  readonly density: 1 | 2 | 4;
  readonly renderMode: 'default' | 'emissive';
  readonly background: string;
  readonly backgroundAlpha: 0 | 255;
  readonly palette: ReadonlyMap<string, PaletteRole>;
  readonly stamps: ReadonlyMap<string, TextureStamp>;
  readonly charts: readonly PreparedChart[];
  readonly grain: ProgramTextureGrain;
  readonly tone: 'none' | 'voxel' | 'painterly';
  readonly defaultPbr: ChartPbrSettings;
  readonly defaultSurfaceRole?: string;
}

// ── Scene OBB index for Contact AO, Bent AO, and model-space gradients ───────────────────────

const FACE_NORMALS: Readonly<Record<FaceDirection, Vec3>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  west: [-1, 0, 0],
  east: [1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

const numVal = (v: { readonly numerator: bigint; readonly denominator: bigint }): number =>
  Number(v.numerator) / Number(v.denominator);

const vec3Prop = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  fallback: Vec3,
): Vec3 => {
  const entry = props.find((p) => p.name === name);
  if (entry === undefined || entry.value.kind !== 'vector' || entry.value.values.length !== 3) {
    return fallback;
  }
  const nums = entry.value.values.map((v) => numVal(v.value));
  return nums.every(Number.isFinite) ? [nums[0]!, nums[1]!, nums[2]!] : fallback;
};

const vec2Prop = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
): readonly [number, number] | null => {
  const entry = props.find((p) => p.name === name);
  if (entry === undefined || entry.value.kind !== 'vector' || entry.value.values.length !== 2) {
    return null;
  }
  const a = numVal(entry.value.values[0]!.value);
  const b = numVal(entry.value.values[1]!.value);
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
};

const boolProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  fallback: boolean,
): boolean => {
  const entry = props.find((p) => p.name === name);
  return entry?.value.kind === 'boolean' ? entry.value.value : fallback;
};

const scalarProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  fallback: number,
): number => {
  const entry = props.find((p) => p.name === name);
  if (entry?.value.kind !== 'number') return fallback;
  const val = numVal(entry.value.value);
  return Number.isFinite(val) ? val : fallback;
};

const chainTransformPoint = (
  localFromPivot: Vec3,
  ownerOrigin: Vec3,
  ownerRotation: Vec3,
  ancestors: readonly BoneTransform[],
): Vec3 => {
  const parent = ancestors[0];
  let point = add3(
    canonicalRotatePoint(localFromPivot, ownerRotation),
    sub3(ownerOrigin, parent ? parent.origin : [0, 0, 0]),
  );
  for (let i = 0; i < ancestors.length; i += 1) {
    const bone = ancestors[i]!;
    const grandParent = ancestors[i + 1];
    point = add3(
      canonicalRotatePoint(point, bone.rotation),
      sub3(bone.origin, grandParent ? grandParent.origin : [0, 0, 0]),
    );
  }
  return point;
};

const chainRotateDir = (
  dir: Vec3,
  ownerRotation: Vec3,
  ancestors: readonly BoneTransform[],
): Vec3 => {
  let vec = canonicalRotatePoint(dir, ownerRotation);
  for (const bone of ancestors) vec = canonicalRotatePoint(vec, bone.rotation);
  return vec;
};

const worldAabbFromBasis = (
  center: Vec3,
  ax: Vec3,
  ay: Vec3,
  az: Vec3,
  half: Vec3,
): Readonly<{ readonly min: Vec3; readonly max: Vec3 }> => {
  const ext0 = Math.abs(ax[0]) * half[0] + Math.abs(ay[0]) * half[1] + Math.abs(az[0]) * half[2];
  const ext1 = Math.abs(ax[1]) * half[0] + Math.abs(ay[1]) * half[1] + Math.abs(az[1]) * half[2];
  const ext2 = Math.abs(ax[2]) * half[0] + Math.abs(ay[2]) * half[1] + Math.abs(az[2]) * half[2];
  return {
    min: [center[0] - ext0, center[1] - ext1, center[2] - ext2],
    max: [center[0] + ext0, center[1] + ext1, center[2] + ext2],
  };
};

const buildBoxObb = (
  node: InstantiatedGeometryNode,
  chartKey: string | null,
  offset: Vec3,
  ancestors: readonly BoneTransform[],
  origin: Vec3,
  size: Vec3,
  inflate: number,
): SceneObb => {
  const position = vec3Prop(node.properties, 'offset', [0, 0, 0]);
  const rotation = vec3Prop(node.properties, 'rotate', [0, 0, 0]);
  const pivot = add3(vec3Prop(node.properties, 'pivot', [0, 0, 0]), offset);
  const ownerOrigin = add3(pivot, position);
  const half: Vec3 = [size[0] / 2 + inflate, size[1] / 2 + inflate, size[2] / 2 + inflate];
  const localCenter = sub3(
    [origin[0] + size[0] / 2, origin[1] + size[1] / 2, origin[2] + size[2] / 2],
    pivot,
  );
  const center = chainTransformPoint(localCenter, ownerOrigin, rotation, ancestors);
  const ax = chainRotateDir([1, 0, 0], rotation, ancestors);
  const ay = chainRotateDir([0, 1, 0], rotation, ancestors);
  const az = chainRotateDir([0, 0, 1], rotation, ancestors);
  const aabb = worldAabbFromBasis(center, ax, ay, az, half);
  return {
    id: node.id,
    chartKey,
    origin,
    size,
    pivot,
    position,
    rotation,
    ownerOrigin,
    ancestors,
    center,
    half,
    ax,
    ay,
    az,
    aabbMin: aabb.min,
    aabbMax: aabb.max,
  };
};

const buildCylinderObb = (
  node: InstantiatedGeometryNode,
  chartKey: string | null,
  offset: Vec3,
  ancestors: readonly BoneTransform[],
): SceneObb => {
  const org = add3(vec3Prop(node.properties, 'at', [0, 0, 0]), offset);
  const radius = scalarProp(node.properties, 'radius', 1);
  const radiusTop = scalarProp(node.properties, 'radius_top', radius);
  const r = Math.max(radius, radiusTop);
  const h = scalarProp(node.properties, 'height', 1);
  const ax = node.axis ?? 'y';
  const origin: Vec3 =
    ax === 'y'
      ? [org[0] - r, org[1], org[2] - r]
      : ax === 'x'
        ? [org[0], org[1] - r, org[2] - r]
        : [org[0] - r, org[1] - r, org[2]];
  const size: Vec3 =
    ax === 'y' ? [r * 2, h, r * 2] : ax === 'x' ? [h, r * 2, r * 2] : [r * 2, r * 2, h];
  return {
    ...buildBoxObb(node, chartKey, offset, ancestors, origin, size, 0),
    cylinder: {
      origin: org,
      radius,
      radiusTop,
      height: h,
      sides: scalarProp(node.properties, 'sides', 8),
      axis: ax,
    },
  };
};

const buildPlaneObb = (
  node: InstantiatedGeometryNode,
  chartKey: string | null,
  offset: Vec3,
  ancestors: readonly BoneTransform[],
): SceneObb | null => {
  const size2 = vec2Prop(node.properties, 'size');
  if (size2 === null) return null;
  const rawOrigin = vec3Prop(node.properties, 'at', [0, 0, 0]);
  const position = add3(rawOrigin, offset);
  const rotation = vec3Prop(node.properties, 'rotate', [0, 0, 0]);
  const pivot = vec3Prop(node.properties, 'pivot', [0, 0, 0]);
  const u = vec3Prop(node.properties, 'u_axis', [1, 0, 0]);
  const v = vec3Prop(node.properties, 'v_axis', [0, 1, 0]);
  const normal = cross3(u, v);
  const basis: PlaneBasisSpec = { u, v, normal };
  const ownerOrigin = add3(pivot, position);
  const half: Vec3 = [size2[0] / 2, size2[1] / 2, 0.02];
  const localCenter = add3(
    add3(scale3(u, half[0] - pivot[0]), scale3(v, half[1] - pivot[1])),
    scale3(normal, -pivot[2]),
  );
  const center = chainTransformPoint(localCenter, ownerOrigin, rotation, ancestors);
  const ax = chainRotateDir(u, rotation, ancestors);
  const ay = chainRotateDir(v, rotation, ancestors);
  const az = chainRotateDir(normal, rotation, ancestors);
  const aabb = worldAabbFromBasis(center, ax, ay, az, half);
  return {
    id: node.id,
    chartKey,
    origin: rawOrigin,
    size: [size2[0], size2[1], 0],
    pivot,
    position,
    rotation,
    ownerOrigin,
    ancestors,
    planeBasis: basis,
    center,
    half,
    ax,
    ay,
    az,
    aabbMin: aabb.min,
    aabbMax: aabb.max,
  };
};

const buildNodeObb = (
  node: InstantiatedGeometryNode,
  offset: Vec3,
  ancestors: readonly BoneTransform[],
): SceneObb | null => {
  const chartKey =
    node.surface === null ? null : `${node.surface.surface.key}\u0000${node.surface.chart}`;
  if (node.kind === 'cube' || node.kind === 'taper' || node.kind === 'wedge') {
    return buildBoxObb(
      node,
      chartKey,
      offset,
      ancestors,
      add3(vec3Prop(node.properties, 'at', [0, 0, 0]), offset),
      vec3Prop(node.properties, 'size', [1, 1, 1]),
      scalarProp(node.properties, 'inflate', 0),
    );
  }
  if (node.kind === 'cylinder') return buildCylinderObb(node, chartKey, offset, ancestors);
  if (node.kind === 'plane') return buildPlaneObb(node, chartKey, offset, ancestors);
  return null;
};

const collectObbs = (
  nodes: readonly InstantiatedGeometryNode[],
  offset: Vec3,
  ancestors: readonly BoneTransform[],
  out: SceneObb[],
): void => {
  for (const node of nodes) {
    if (!boolProp(node.properties, 'visible', true)) continue;
    if (node.kind === 'bone') {
      const pivot = add3(vec3Prop(node.properties, 'pivot', [0, 0, 0]), offset);
      const pos = vec3Prop(node.properties, 'at', [0, 0, 0]);
      const rot = vec3Prop(node.properties, 'rotate', [0, 0, 0]);
      collectObbs(
        node.children,
        offset,
        [{ origin: add3(pivot, pos), rotation: rot }, ...ancestors],
        out,
      );
      continue;
    }
    const obb = buildNodeObb(node, offset, ancestors);
    if (obb !== null) out.push(obb);
    if (node.children.length > 0) collectObbs(node.children, offset, ancestors, out);
  }
};

const texelSurfaceAndNormal = (
  obb: SceneObb,
  region: TextureRegion,
  x: number,
  y: number,
): Readonly<{ readonly point: Vec3; readonly normal: Vec3 }> => {
  if (obb.planeBasis !== undefined) {
    const { u, v, normal } = obb.planeBasis;
    const s = region.density ?? 1;
    const su = (x + 0.5) / s - obb.pivot[0];
    const sv = (region.height - 0.5 - y) / s - obb.pivot[1];
    const localFromPivot = add3(add3(scale3(u, su), scale3(v, sv)), scale3(normal, -obb.pivot[2]));
    return {
      point: chainTransformPoint(localFromPivot, obb.ownerOrigin, obb.rotation, obb.ancestors),
      normal: chainRotateDir(normal, obb.rotation, obb.ancestors),
    };
  }
  const dir = region.direction ?? 'north';
  if (obb.cylinder !== undefined) {
    const surface = cylinderTexelToLocal(
      obb.cylinder,
      dir,
      (x + 0.5) / region.width,
      (y + 0.5) / region.height,
    );
    return {
      point: chainTransformPoint(
        sub3(surface.point, obb.pivot),
        obb.ownerOrigin,
        obb.rotation,
        obb.ancestors,
      ),
      normal: chainRotateDir(surface.normal, obb.rotation, obb.ancestors),
    };
  }
  const p = boxSurfacePoint(region, x, y);
  return {
    point: chainTransformPoint(
      sub3(add3(obb.origin, p), obb.pivot),
      obb.ownerOrigin,
      obb.rotation,
      obb.ancestors,
    ),
    normal: chainRotateDir(FACE_NORMALS[dir], obb.rotation, obb.ancestors),
  };
};

export const buildTextureSceneContext = (ir: InstantiatedAssetIr): TextureSceneContext => {
  const obbs: SceneObb[] = [];
  for (const instance of ir.instances) {
    const o = instance.placement.origin;
    const offset: Vec3 =
      instance.placementAuthority === 'socket'
        ? [numVal(o[0]), numVal(o[1]), numVal(o[2])]
        : [0, 0, 0];
    collectObbs(instance.geometry, offset, [], obbs);
  }
  const byChart = new Map<string, SceneObb[]>();
  const min: [number, number, number] =
    obbs.length === 0 ? [0, 0, 0] : [Infinity, Infinity, Infinity];
  const max: [number, number, number] =
    obbs.length === 0 ? [1, 1, 1] : [-Infinity, -Infinity, -Infinity];
  for (const obb of obbs) {
    for (let i = 0; i < 3; i += 1) {
      min[i] = Math.min(min[i]!, obb.aabbMin[i]!);
      max[i] = Math.max(max[i]!, obb.aabbMax[i]!);
    }
    if (obb.chartKey === null) continue;
    const list = byChart.get(obb.chartKey);
    if (list) list.push(obb);
    else byChart.set(obb.chartKey, [obb]);
  }
  const worldPointFor = (chartKey: string, region: TextureRegion, x: number, y: number): Vec3 => {
    const obb = byChart.get(chartKey)?.[0];
    return obb === undefined
      ? boxSurfacePoint(region, x, y)
      : texelSurfaceAndNormal(obb, region, x, y).point;
  };
  return { obbs, byChart, boundsMin: min, boundsMax: max, worldPointFor };
};

// ── Contact AO & Bent AO ─────────────────────────────────────────────────────────────────────

type PatternStatement = Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;

const CONTACT_PROBE_OFFSET = 0.08;
const BENT_PROBE_OFFSET = 0.2;
const SURFACE_COST = 6;

const distanceToObb = (
  px: number,
  py: number,
  pz: number,
  obb: SceneObb,
  radius: number,
): number => {
  if (
    px < obb.aabbMin[0] - radius ||
    px > obb.aabbMax[0] + radius ||
    py < obb.aabbMin[1] - radius ||
    py > obb.aabbMax[1] + radius ||
    pz < obb.aabbMin[2] - radius ||
    pz > obb.aabbMax[2] + radius
  ) {
    return Infinity;
  }
  const dx0 = px - obb.center[0];
  const dy0 = py - obb.center[1];
  const dz0 = pz - obb.center[2];
  const dx = Math.max(
    0,
    Math.abs(dx0 * obb.ax[0] + dy0 * obb.ax[1] + dz0 * obb.ax[2]) - obb.half[0],
  );
  const dy = Math.max(
    0,
    Math.abs(dx0 * obb.ay[0] + dy0 * obb.ay[1] + dz0 * obb.ay[2]) - obb.half[1],
  );
  const dz = Math.max(
    0,
    Math.abs(dx0 * obb.az[0] + dy0 * obb.az[1] + dz0 * obb.az[2]) - obb.half[2],
  );
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
};

const collectAoNeighbors = (
  owner: SceneObb | undefined,
  scene: TextureSceneContext | undefined,
  radius: number,
  regions: readonly TextureRegion[],
  mode: 'contact' | 'bent',
): readonly SceneObb[] | null => {
  const setup = sampleBudget(regions, SURFACE_COST);
  if (setup === null) return null;
  if (setup === 0 || owner === undefined || scene === undefined) return [];
  const probes = mode === 'contact' && owner.planeBasis !== undefined ? 2 : 1;
  const maxNeighbors = Math.floor((MAX_TEXTURE_WORK - setup) / ((setup / SURFACE_COST) * probes));
  const pad = radius + (mode === 'contact' ? CONTACT_PROBE_OFFSET : BENT_PROBE_OFFSET);
  const minX = owner.aabbMin[0] - pad;
  const minY = owner.aabbMin[1] - pad;
  const minZ = owner.aabbMin[2] - pad;
  const maxX = owner.aabbMax[0] + pad;
  const maxY = owner.aabbMax[1] + pad;
  const maxZ = owner.aabbMax[2] + pad;
  const nearby: SceneObb[] = [];
  for (const other of scene.obbs) {
    if (
      other.id === owner.id ||
      other.aabbMax[0] < minX ||
      other.aabbMin[0] > maxX ||
      other.aabbMax[1] < minY ||
      other.aabbMin[1] > maxY ||
      other.aabbMax[2] < minZ ||
      other.aabbMin[2] > maxZ
    ) {
      continue;
    }
    if (nearby.length === maxNeighbors) return null;
    nearby.push(other);
  }
  return nearby;
};

const aoStepAt = (
  surface: Readonly<{ readonly point: Vec3; readonly normal: Vec3 }>,
  hasBack: boolean,
  obbs: readonly SceneObb[],
  radius: number,
  strength: number,
): number => {
  const [px, py, pz] = surface.point;
  const nx = surface.normal[0] * CONTACT_PROBE_OFFSET;
  const ny = surface.normal[1] * CONTACT_PROBE_OFFSET;
  const nz = surface.normal[2] * CONTACT_PROBE_OFFSET;
  let nearest = Infinity;
  for (const other of obbs) {
    const front = distanceToObb(px + nx, py + ny, pz + nz, other, radius);
    const dist = hasBack
      ? Math.min(front, distanceToObb(px - nx, py - ny, pz - nz, other, radius))
      : front;
    if (dist < nearest) nearest = dist;
    if (nearest === 0) break;
  }
  if (nearest >= radius) return 0;
  const factor = strength * (1 - nearest / radius);
  return factor >= 0.55 ? 2 : factor >= 0.2 ? 1 : 0;
};

const readAoRadius = (
  entry: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | null => {
  if (entry === undefined) return 1.5;
  const val = context.evaluate(entry.value);
  if (val?.kind !== 'number' || (val.value.unit !== 'unit' && val.value.unit !== 'texel')) {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pattern',
      'AO radius requires a unit or texel scalar.',
    );
    return null;
  }
  const num = Number(val.value.numerator) / Number(val.value.denominator);
  if (!Number.isFinite(num) || num <= 0 || num > 16) {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pattern',
      'AO radius must be positive and at most 16.',
    );
    return null;
  }
  return num;
};

const applyAoRegion = (
  grid: PaintGrid,
  region: TextureRegion,
  owner: SceneObb,
  hasBack: boolean,
  nearby: readonly SceneObb[],
  radius: number,
  strength: number,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const step = aoStepAt(
        texelSurfaceAndNormal(owner, region, x, y),
        hasBack,
        nearby,
        radius,
        strength,
      );
      const index = (region.y + y) * grid.width + region.x + x;
      if (step > grid.ao[index]!) grid.ao[index] = step;
    }
  }
};

const applyAoPattern = (
  statement: PatternStatement,
  chartKey: string,
  regions: readonly TextureRegion[],
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.ao!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return false;
  const strength = readBoundedRatio(entries.get('strength'), 0.8, 'AO strength', context, report);
  const radius = readAoRadius(entries.get('radius'), context, report);
  if (strength === null || radius === null) return false;
  const owner = scene?.byChart.get(chartKey)?.[0];
  const nearby = collectAoNeighbors(owner, scene, radius, regions, 'contact');
  if (nearby === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Contact AO exceeds the bounded work budget.',
    );
    return false;
  }
  if (owner === undefined || nearby.length === 0) return true;
  const hasBack = owner.planeBasis !== undefined;
  for (const region of regions)
    applyAoRegion(grid, region, owner, hasBack, nearby, radius, strength);
  return true;
};

const bentAoAtTexel = (
  surface: Readonly<{ readonly point: Vec3; readonly normal: Vec3 }>,
  nearby: readonly SceneObb[],
  radius: number,
): number => {
  const px = surface.point[0] + surface.normal[0] * BENT_PROBE_OFFSET;
  const py = surface.point[1] + surface.normal[1] * BENT_PROBE_OFFSET;
  const pz = surface.point[2] + surface.normal[2] * BENT_PROBE_OFFSET;
  let nearest = Infinity;
  for (const other of nearby) {
    const d = distanceToObb(px, py, pz, other, radius);
    if (d < nearest) nearest = d;
    if (nearest === 0) break;
  }
  return nearest >= radius ? 0 : 1 - nearest / radius;
};

const computeBentAoForChart = (
  chartKey: string,
  width: number,
  height: number,
  regions: readonly TextureRegion[],
  scene: TextureSceneContext | undefined,
): Float32Array | undefined => {
  const owners = scene?.byChart.get(chartKey);
  if (scene === undefined || owners === undefined || owners.length !== 1) return undefined;
  const owner = owners[0]!;
  const radius = 1.6;
  const nearby = collectAoNeighbors(owner, scene, radius, regions, 'bent');
  if (nearby === null || nearby.length === 0) return undefined;
  const out = new Float32Array(width * height);
  for (const region of regions) {
    for (let y = 0; y < region.height; y += 1) {
      for (let x = 0; x < region.width; x += 1) {
        out[(region.y + y) * width + region.x + x] = bentAoAtTexel(
          texelSurfaceAndNormal(owner, region, x, y),
          nearby,
          radius,
        );
      }
    }
  }
  return out;
};

// ── Pattern statement dispatch ───────────────────────────────────────────────────────────────

const readBlotchScale = (
  expression: ProgramProperty['value'],
  context: TextureExpressionContext,
  report: TextureReporter,
  fallback: SourceSpan,
): readonly [number, number, number] | null => {
  if (
    expression.kind !== 'vector' ||
    !Array.isArray(expression.values) ||
    expression.values.length !== 3
  ) {
    report.report(
      expression.span ?? fallback,
      'asset.texture.invalid-vector',
      'Pattern scale requires three texel scalars.',
    );
    return null;
  }
  const result: number[] = [];
  for (const entry of expression.values) {
    const value = context.evaluate(entry, 'texel');
    if (
      value?.kind !== 'number' ||
      value.value.unit !== 'texel' ||
      value.value.denominator !== 1n
    ) {
      report.report(
        entry.span,
        'asset.texture.invalid-vector',
        'Pattern scale requires integral texel scalars.',
      );
      return null;
    }
    const converted = Number(value.value.numerator);
    if (!Number.isSafeInteger(converted)) {
      report.report(
        entry.span,
        'asset.texture.invalid-vector',
        'Pattern scale exceeds the safe texel range.',
      );
      return null;
    }
    result.push(converted);
  }
  return [result[0]!, result[1]!, result[2]!] as const;
};

const readBlotchSettings = (
  statement: PatternStatement,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  report: TextureReporter,
): PatternSettings | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.blotch!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const paintProp = entries.get('paint');
  const densityProp = entries.get('density');
  if (paintProp === undefined || densityProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Blotch pattern is incomplete.',
    );
    return null;
  }
  const selected = readRole(
    paintProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    paintProp.span,
  );
  const scaleProp = entries.get('scale');
  const scaleValue = scaleProp
    ? readBlotchScale(scaleProp.value, context, report, scaleProp.span)
    : ([1, 1, 1] as const);
  const densityEval = context.evaluate(densityProp.value, 'ratio');
  const densityValue =
    densityEval?.kind === 'number' &&
    densityEval.value.unit === 'ratio' &&
    densityEval.value.denominator > 0n
      ? { numerator: densityEval.value.numerator, denominator: densityEval.value.denominator }
      : null;
  if (densityValue === null) {
    report.report(
      densityProp.value.span ?? densityProp.span,
      'asset.texture.invalid-ratio',
      'Pattern density requires a ratio.',
    );
  }
  const phaseProp = entries.get('phase');
  const phaseValue = phaseProp
    ? readInteger(
        phaseProp.value,
        context,
        'plain',
        report.path,
        propertyIssue(report),
        phaseProp.span,
      )
    : 0n;
  if (selected === null || scaleValue === null || densityValue === null || phaseValue === null)
    return null;
  if (
    !scaleValue.every((v) => v >= 1 && v <= 128) ||
    phaseValue < 0n ||
    phaseValue > 0xffffffffn ||
    densityValue.numerator < 0n ||
    densityValue.numerator > densityValue.denominator
  ) {
    report.report(
      statement.span,
      'asset.texture.invalid-pattern',
      'Blotch settings are outside their closed bounds.',
    );
    return null;
  }
  return {
    paint: selected.name,
    scale: scaleValue,
    density: densityValue,
    phase: Number(phaseValue),
  };
};

const applyPatternStatement = (
  statement: PatternStatement,
  chartKey: string,
  stampSeen: boolean,
  regions: readonly TextureRegion[],
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  if (stampSeen && statement.algorithm !== 'ao') {
    report.report(
      statement.span,
      'asset.texture.order',
      'Procedural patterns must precede stamp placement.',
    );
    return false;
  }
  if (statement.algorithm === 'gradient') {
    return applyGradientPattern(
      statement,
      chartKey,
      regions,
      prepared.palette,
      context,
      grid,
      scene,
      report,
    );
  }
  if (statement.algorithm === 'border') {
    return applyBorderPattern(statement, regions, prepared.palette, context, grid, report);
  }
  if (statement.algorithm === 'stripe') {
    return applyStripePattern(statement, regions, prepared.palette, context, grid, report);
  }
  if (statement.algorithm === 'ao') {
    return applyAoPattern(statement, chartKey, regions, context, grid, scene, report);
  }
  if (statement.algorithm === 'edge') {
    return applyEdgePattern(statement, regions, context, grid, report);
  }
  const settings = readBlotchSettings(statement, prepared.palette, context, report);
  return (
    settings !== null &&
    applyPattern(grid, regions, settings, propertyIssue(report), report.path, statement.span)
  );
};

// ── Gutter bleed & cutout masks ──────────────────────────────────────────────────────────────

const isCutoutChart = (chart: PreparedChart, backgroundAlpha: 0 | 255): boolean =>
  chart.chart.layout === 'flat' && (chart.coverage !== null || backgroundAlpha === 0);

const hasGutterMargin = (
  origin: readonly [number, number],
  width: number,
  height: number,
  atlasWidth: number,
  atlasHeight: number,
): boolean =>
  origin[0] >= 1 &&
  origin[1] >= 1 &&
  origin[0] + width + 1 <= atlasWidth &&
  origin[1] + height + 1 <= atlasHeight;

const emitGutterAlphaMasks = (
  id: string,
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  backgroundAlpha: 0 | 255,
  emit: (mask: TextureAlphaMask) => boolean,
): boolean => {
  if (chart.coverage === null) return true;
  if (!emit(maskFor(id, chart.origin, chart.abiWidth, chart.abiHeight, chart.coverage)))
    return false;
  if (
    backgroundAlpha === 0 ||
    !chart.autoPacked ||
    !hasGutterMargin(chart.origin, chart.abiWidth, chart.abiHeight, atlasWidth, atlasHeight)
  ) {
    return true;
  }
  const [ox, oy] = chart.origin;
  const w = chart.abiWidth;
  const h = chart.abiHeight;
  return (
    emit(maskFor(`${id}:gtop`, [ox - 1, oy - 1], w + 2, 1, '0'.repeat(w + 2))) &&
    emit(maskFor(`${id}:gbot`, [ox - 1, oy + h], w + 2, 1, '0'.repeat(w + 2))) &&
    emit(maskFor(`${id}:gl`, [ox - 1, oy], 1, h, '0'.repeat(h))) &&
    emit(maskFor(`${id}:gr`, [ox + w, oy], 1, h, '0'.repeat(h)))
  );
};

const pushClampedRowSpans = (
  spans: readonly TextureCanvasDetail[],
  ox: number,
  width: number,
  targetY: number,
  tag: string,
  owner: string,
  emit: EmitDetail,
): boolean => {
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const extendLeft = span.x === ox ? 1 : 0;
    const extendRight = span.x + span.width === ox + width ? 1 : 0;
    const ok = emit(
      Object.freeze({
        id: `${owner}:bleed:${tag}:${i}`,
        color: span.color,
        alpha: 255,
        x: span.x - extendLeft,
        y: targetY,
        width: span.width + extendLeft + extendRight,
        height: 1,
      }),
    );
    if (!ok) return false;
  }
  return true;
};

const pushVerticalColumnSpans = (
  colors: readonly (string | undefined)[],
  targetX: number,
  oy: number,
  tag: string,
  owner: string,
  emit: EmitDetail,
): boolean => {
  let row = 0;
  while (row < colors.length) {
    const color = colors[row];
    if (color === undefined) {
      row += 1;
      continue;
    }
    let end = row + 1;
    while (end < colors.length && colors[end] === color) end += 1;
    const ok = emit(
      Object.freeze({
        id: `${owner}:bleed:${tag}:${row}`,
        color,
        alpha: 255,
        x: targetX,
        y: oy + row,
        width: 1,
        height: end - row,
      }),
    );
    if (!ok) return false;
    row = end;
  }
  return true;
};

const createChartDetailEmitter = (
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  backgroundAlpha: 0 | 255,
  owner: string,
  emit: EmitDetail,
): Readonly<{ emitDetail: EmitDetail; emitGutter: () => boolean }> => {
  const [ox, oy] = chart.origin;
  const w = chart.abiWidth;
  const h = chart.abiHeight;
  if (
    isCutoutChart(chart, backgroundAlpha) ||
    !chart.autoPacked ||
    !hasGutterMargin(chart.origin, w, h, atlasWidth, atlasHeight)
  ) {
    return { emitDetail: emit, emitGutter: () => true };
  }
  const topRow: TextureCanvasDetail[] = [];
  const bottomRow: TextureCanvasDetail[] = [];
  const leftColors = new Array<string | undefined>(h);
  const rightColors = new Array<string | undefined>(h);
  const emitDetail: EmitDetail = (detail) => {
    if (!emit(detail)) return false;
    if (detail.y === oy) topRow.push(detail);
    if (detail.y === oy + h - 1) bottomRow.push(detail);
    const row = detail.y - oy;
    if (detail.x === ox) leftColors[row] = detail.color;
    if (detail.x + detail.width === ox + w) rightColors[row] = detail.color;
    return true;
  };
  const emitGutter = () =>
    pushClampedRowSpans(topRow, ox, w, oy - 1, 'top', owner, emit) &&
    pushClampedRowSpans(bottomRow, ox, w, oy + h, 'bottom', owner, emit) &&
    pushVerticalColumnSpans(leftColors, ox - 1, oy, 'left', owner, emit) &&
    pushVerticalColumnSpans(rightColors, ox + w, oy, 'right', owner, emit);
  return { emitDetail, emitGutter };
};

// ── Tonal area & pre-grain telemetry ─────────────────────────────────────────────────────────

interface TonalBand {
  role: number;
  luma: number;
  samples: number;
  patches: number;
  area: number;
}

type TonalBands = Map<number, TonalBand>;

const matchPatch2x2 = (
  grid: PaintGrid,
  i: number,
  covered: Uint8Array,
  sides?: Uint8Array,
): number | null => {
  const indices = [i, i + 1, i + grid.width, i + grid.width + 1];
  for (const j of indices) {
    if (
      grid.values[j] !== grid.values[i] ||
      grid.tones[j] !== grid.tones[i] ||
      sides?.[j] !== sides?.[i]
    ) {
      return null;
    }
  }
  let area = 0;
  for (const j of indices) {
    if (!covered[j]) area += 1;
    covered[j] = 1;
  }
  return area;
};

const recordTonalBand = (
  bands: TonalBands,
  grid: PaintGrid,
  i: number,
  interior: boolean,
  covered: Uint8Array,
  sides?: Uint8Array,
): void => {
  const role = grid.values[i]!;
  const palette = grid.roles[role];
  if (palette?.kind !== 'ramp') return;
  const tone = grid.tones[i]!;
  const key = role * 5 + tone;
  let band = bands.get(key);
  if (!band) {
    band = { role, luma: relativeLuminance(palette.tones[tone]!), samples: 0, patches: 0, area: 0 };
    bands.set(key, band);
  }
  band.samples += 1;
  const area = interior ? matchPatch2x2(grid, i, covered, sides) : null;
  if (area !== null) {
    band.patches += 1;
    band.area += area;
  }
};

const bandPopulation = (bands: TonalBands): number => {
  let n = 0;
  for (const b of bands.values()) n += b.samples;
  return n;
};

const supportedTonalArea = (left: TonalBands, right = left): number => {
  const total = bandPopulation(left) + (left === right ? 0 : bandPopulation(right));
  const candidates: TonalBand[] = [];
  for (const b of right.values()) {
    if (b.patches / b.samples > (b.samples / total) ** 3 + 0.04) candidates.push(b);
  }
  let support = 0;
  for (const a of left.values()) {
    if (a.patches / a.samples <= (a.samples / total) ** 3 + 0.04) continue;
    for (const b of candidates) {
      if ((left === right || a.role !== b.role) && Math.abs(a.luma - b.luma) >= 0.035) {
        support = Math.max(support, Math.min(a.area, b.area));
      }
    }
  }
  return support;
};

const sampleTonalFace = (
  grid: PaintGrid,
  covered: Uint8Array,
  roles: TonalBands[],
  sides: Uint8Array | undefined,
  gradientCovered: Uint8Array | undefined,
  region: TextureRegion,
): number => {
  const start: TonalBands = new Map();
  const end: TonalBands = new Map();
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const i = (y + region.y) * grid.width + x + region.x;
      const interior = x + 1 < region.width && y + 1 < region.height;
      recordTonalBand(roles[grid.values[i]!]!, grid, i, interior, covered);
      if (gradientCovered && sides?.[i]) {
        recordTonalBand(sides[i] === 1 ? start : end, grid, i, interior, gradientCovered, sides);
      }
    }
  }
  return supportedTonalArea(start, end);
};

const tonalArea = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  sides?: Uint8Array,
): number => {
  const covered = new Uint8Array(grid.values.length);
  const gradientCovered = sides && new Uint8Array(grid.values.length);
  const roles: TonalBands[] = grid.roles.map(() => new Map());
  let gradients = 0;
  for (const region of regions) {
    gradients += sampleTonalFace(grid, covered, roles, sides, gradientCovered, region);
  }
  let within = 0;
  for (const bands of roles) within += supportedTonalArea(bands);
  return Math.max(within, gradients);
};

const faceSymmetryRatio = (grid: PaintGrid, region: TextureRegion): number => {
  if (region.width <= 1) return 1;
  let total = 0;
  let matched = 0;
  const half = Math.floor(region.width / 2);
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < half; x += 1) {
      const leftIdx = (region.y + y) * grid.width + region.x + x;
      const rightIdx = (region.y + y) * grid.width + region.x + (region.width - 1 - x);
      const lVal = grid.values[leftIdx]!;
      const rVal = grid.values[rightIdx]!;
      if (lVal === 0 && rVal === 0) continue;
      total += 1;
      if (lVal === rVal && grid.tones[leftIdx] === grid.tones[rightIdx]) matched += 1;
    }
  }
  return total === 0 ? 1 : matched / total;
};

interface ChartCounts {
  visibleTexels: number;
  authoredDeltaTexels: number;
  aoTexels: number;
  protectedTexels: number;
}

const recordTexelCount = (
  grid: PaintGrid,
  index: number,
  baseRoleId: number,
  roles: Set<number>,
  counts: ChartCounts,
): void => {
  const role = grid.values[index]!;
  if (role === 0) return;
  counts.visibleTexels += 1;
  roles.add(role);
  const hasAo = grid.ao[index]! > 0;
  if (hasAo) counts.aoTexels += 1;
  if (grid.fixed[index] !== 0) counts.protectedTexels += 1;
  if (role !== baseRoleId || hasAo) counts.authoredDeltaTexels += 1;
};

const accumulateRegionCounts = (
  grid: PaintGrid,
  region: TextureRegion,
  baseRoleId: number,
  roles: Set<number>,
  counts: ChartCounts,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      recordTexelCount(grid, (region.y + y) * grid.width + region.x + x, baseRoleId, roles, counts);
    }
  }
};

const snapshotChartPreGrain = (
  id: string,
  layout: 'box' | 'flat',
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  baseRoleId: number,
  modeFor: (region: TextureRegion) => GrainMode,
): Omit<ChartAuthoringTelemetry, 'tonalArea'> => {
  const counts: ChartCounts = {
    visibleTexels: 0,
    authoredDeltaTexels: 0,
    aoTexels: 0,
    protectedTexels: 0,
  };
  const roles = new Set<number>();
  const regionGrainModes: Record<string, GrainMode> = {};
  const faceSymmetry: Record<string, number> = {};
  for (const region of regions) {
    const key: FaceDirection | 'flat' = region.direction ?? 'flat';
    regionGrainModes[key] = modeFor(region);
    faceSymmetry[key] = faceSymmetryRatio(grid, region);
    accumulateRegionCounts(grid, region, baseRoleId, roles, counts);
  }
  return freeze({
    id,
    layout,
    visibleTexels: counts.visibleTexels,
    authoredDeltaTexels: counts.authoredDeltaTexels,
    aoTexels: counts.aoTexels,
    protectedTexels: counts.protectedTexels,
    distinctRoles: roles.size,
    regionGrainModes: freeze(regionGrainModes),
    faceSymmetry: freeze(faceSymmetry),
  });
};

// ── PBR reading & atlas synthesis ────────────────────────────────────────────────────────────

interface ChartPbrGridEntry {
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly pbr: ChartPbrSettings;
  readonly grid: PaintGrid;
  readonly regions: readonly TextureRegion[];
  readonly regionGrainModes: readonly GrainMode[];
  readonly seed?: number;
  readonly autoPacked?: boolean;
  readonly isCutout?: boolean;
  readonly curvature?: ChartCurvatureMask;
}

const GRAIN_NORMAL_DEFAULT: Readonly<Record<GrainMode, number>> = {
  clustered: 0.3,
  wood: 0.26,
  brushed: 0.26,
  fur: 0.26,
  cloth: 0.24,
  soft: 0.1,
  none: 0,
};

export const readPbrProperties = (
  entries: ReadonlyMap<string, ProgramProperty>,
  defaults: ChartPbrSettings,
  context: TextureExpressionContext,
  report: TextureReporter,
): ChartPbrSettings | null => {
  const scalar = <T extends number | undefined>(key: (typeof PBR_KEYS)[number], defaultValue: T) =>
    readBoundedRatio(entries.get(key), defaultValue, 'PBR', context, report);
  const roughness = scalar(PBR_PROPERTY.roughness, defaults.roughness);
  const metallic = scalar(PBR_PROPERTY.metallic, defaults.metallic);
  const roughnessVariation = scalar(PBR_PROPERTY.roughnessVariation, defaults.roughnessVariation);
  const edgeWear = scalar(PBR_PROPERTY.edgeWear, defaults.edgeWear);
  const normalStrength = scalar(PBR_PROPERTY.normalStrength, defaults.normalStrength);
  if ([roughness, metallic, roughnessVariation, edgeWear, normalStrength].includes(null))
    return null;
  return Object.freeze({
    roughness: roughness!,
    metallic: metallic!,
    roughnessVariation: roughnessVariation!,
    edgeWear: edgeWear!,
    ...(normalStrength !== undefined ? { normalStrength: normalStrength! } : {}),
  });
};

const hasCurvature = (entry: ChartPbrGridEntry): boolean =>
  entry.curvature !== undefined &&
  (entry.curvature.concave.some((v) => v > 0) ||
    (entry.pbr.edgeWear > 0 && entry.curvature.convex.some((v) => v > 0)));

const isUniformPbr = (
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive',
): boolean => {
  if (entries.length === 0) return defaults.roughnessVariation === 0 && defaults.edgeWear === 0;
  const first = entries[0]!.pbr;
  return entries.every(
    (entry) =>
      entry.pbr.roughnessVariation === 0 &&
      entry.pbr.roughness === first.roughness &&
      entry.pbr.metallic === first.metallic &&
      !hasCurvature(entry) &&
      !(renderMode === 'default' && entry.grid.ao.some((step) => step > 0)),
  );
};

const extrudePbrBorder = (
  rgba: Uint8Array,
  atlasWidth: number,
  atlasHeight: number,
  entry: ChartPbrGridEntry,
): void => {
  const [ox, oy] = entry.origin;
  const { width: w, height: h } = entry;
  if (
    !entry.autoPacked ||
    entry.isCutout ||
    ox < 1 ||
    oy < 1 ||
    ox + w + 1 > atlasWidth ||
    oy + h + 1 > atlasHeight
  ) {
    return;
  }
  for (let dy = -1; dy <= h; dy += 1) {
    const sy = Math.max(0, Math.min(h - 1, dy));
    for (let dx = -1; dx <= w; dx += 1) {
      if (dy >= 0 && dy < h && dx >= 0 && dx < w) continue;
      const sx = Math.max(0, Math.min(w - 1, dx));
      const src = ((oy + sy) * atlasWidth + (ox + sx)) * 4;
      rgba.copyWithin(((oy + dy) * atlasWidth + (ox + dx)) * 4, src, src + 4);
    }
  }
};

const fillRectRgba = (
  rgba: Uint8Array,
  atlasWidth: number,
  [x0, y0, w, h]: readonly [number, number, number, number],
  pbr: ChartPbrSettings,
): void => {
  const g = clampByte(pbr.roughness * 255);
  const b = clampByte(pbr.metallic * 255);
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      const dst = (y * atlasWidth + x) * 4;
      rgba[dst] = 255;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = 255;
    }
  }
};

const writeOrmPixel = (
  orm: Uint8Array,
  atlasIdx: number,
  entry: ChartPbrGridEntry,
  src: number,
  h: number,
  ormAo: boolean,
  metallicByte: number,
): void => {
  const varied =
    entry.pbr.roughnessVariation > 0
      ? modelSurfaceRoughness(entry.pbr.roughness, h, entry.pbr.roughnessVariation)
      : entry.pbr.roughness;
  const aoStep = ormAo ? (entry.grid.ao[src] ?? 0) : 0;
  const aoByte = aoStep <= 0 ? 255 : aoStep === 1 ? 196 : 140;
  const curved = applyCurvaturePbr(
    varied,
    aoByte,
    entry.curvature?.convex[src] ?? 0,
    entry.curvature?.concave[src] ?? 0,
    entry.pbr.edgeWear,
  );
  const dst = atlasIdx * 4;
  orm[dst] = curved.aoByte;
  orm[dst + 1] = clampByte(curved.roughness * 255);
  orm[dst + 2] = metallicByte;
  orm[dst + 3] = 255;
};

const samplePbrRegion = (
  atlasWidth: number,
  entry: ChartPbrGridEntry,
  region: TextureRegion,
  grain: GrainMode,
  orm: Uint8Array | undefined,
  ormAo: boolean,
  heights: Float32Array | undefined,
): void => {
  const [ox, oy] = entry.origin;
  const metallicByte = clampByte(entry.pbr.metallic * 255);
  const span = 16 * (region.density ?? 1);
  const sampleH =
    heights || (orm && entry.pbr.roughnessVariation > 0)
      ? modelSurfaceField(grain, entry.seed ?? 0)
      : () => 0.5;
  for (let ly = 0; ly < region.height; ly += 1) {
    const gy = region.y + ly;
    for (let lx = 0; lx < region.width; lx += 1) {
      const gx = region.x + lx;
      const h = clamp01(sampleH((gx + 0.5) / span, (gy + 0.5) / span));
      const atlasIdx = (oy + gy) * atlasWidth + (ox + gx);
      if (heights) heights[atlasIdx] = h;
      if (orm) writeOrmPixel(orm, atlasIdx, entry, gy * entry.width + gx, h, ormAo, metallicByte);
    }
  }
};

const applyPbrEntry = (
  width: number,
  height: number,
  entry: ChartPbrGridEntry,
  orm: Uint8Array | undefined,
  ormAo: boolean,
  normalRegions: NormalRegionBounds[],
  heights: Float32Array | undefined,
): Float32Array | undefined => {
  const [ox, oy] = entry.origin;
  if (orm) fillRectRgba(orm, width, [ox, oy, entry.width, entry.height], entry.pbr);
  for (let i = 0; i < entry.regions.length; i += 1) {
    const region = entry.regions[i]!;
    const grain = entry.regionGrainModes[i] ?? 'none';
    const strength = entry.pbr.normalStrength ?? (ormAo ? GRAIN_NORMAL_DEFAULT[grain] : 0);
    if (strength > 0) {
      heights ??= new Float32Array(width * height).fill(0.5);
      normalRegions.push({
        x: ox + region.x,
        y: oy + region.y,
        width: region.width,
        height: region.height,
        strength,
      });
    }
    if (orm || strength > 0)
      samplePbrRegion(width, entry, region, grain, orm, ormAo, strength > 0 ? heights : undefined);
  }
  if (orm) extrudePbrBorder(orm, width, height, entry);
  return heights;
};

const synthesizeAtlasPbr = (
  width: number,
  height: number,
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive' = 'default',
): TexturePbrMaterial | undefined => {
  const orm = isUniformPbr(entries, defaults, renderMode)
    ? undefined
    : new Uint8Array(width * height * 4);
  if (orm) fillRectRgba(orm, width, [0, 0, width, height], defaults);
  const normalRegions: NormalRegionBounds[] = [];
  let heights: Float32Array | undefined;
  const ormAo = renderMode === 'default';
  for (const entry of entries) {
    heights = applyPbrEntry(width, height, entry, orm, ormAo, normalRegions, heights);
  }
  const metallicRoughness: TexturePbrMapRaster | undefined = orm
    ? { width, height, rgba: publishReadonly(orm) }
    : undefined;
  const normal = heights
    ? synthesizeNormalMapRgba(width, height, heights, normalRegions)
    : undefined;
  const sample = entries[0]?.pbr ?? defaults;
  const roughness = metallicRoughness ? defaults.roughness : sample.roughness;
  const metallic = metallicRoughness ? defaults.metallic : sample.metallic;
  if (
    !metallicRoughness &&
    !normal &&
    roughness === DEFAULT_CHART_PBR.roughness &&
    metallic === DEFAULT_CHART_PBR.metallic
  ) {
    return undefined;
  }
  return Object.freeze({
    roughness,
    metallic,
    ...(metallicRoughness ? { metallicRoughness } : {}),
    ...(normal ? { normal } : {}),
  });
};

// ── Chart composition ────────────────────────────────────────────────────────────────────────

type ChartStatement = ProgramTextureChart['statements'][number];
type FaceStatement = Extract<ChartStatement, { kind: 'face' }>;

interface ComposeContext {
  readonly createGrid: PaintGridFactory;
  readonly layers: AtlasLayers;
  readonly surfaceKey: string;
  readonly prepared: PreparedTexture;
  readonly context: TextureExpressionContext;
  readonly scene: TextureSceneContext | undefined;
  readonly report: TextureReporter;
  readonly usedStamps: Set<string>;
  readonly grainSeed: () => number | null;
}

interface ChartRunState {
  readonly chart: ProgramTextureChart;
  readonly regions: readonly TextureRegion[];
  readonly grid: PaintGrid;
  readonly faceSeen: Set<string>;
  readonly faceGrain: Map<TextureRegion, GrainMode>;
  readonly deferredMirrors: {
    readonly statement: FaceStatement;
    readonly region: TextureRegion;
    readonly prop: ProgramProperty;
  }[];
  stampSeen: boolean;
}

const painterlyToneAt = (
  dir: FaceDirection | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
): PaintTone => {
  if (dir === 'up') return w >= 4 && h >= 4 && x >= 1 && x <= w - 2 && y >= 1 && y <= h - 2 ? 4 : 3;
  if (dir === 'down') return 1;
  if (h <= 2) return y === 0 ? 3 : 2;
  const v = y / (h - 1);
  return v < 0.35 ? 3 : v < 0.75 ? 2 : 1;
};

const applyPainterlyTone = (grid: PaintGrid, regions: readonly TextureRegion[]): void => {
  for (const r of regions) {
    for (let y = 0; y < r.height; y += 1) {
      for (let x = 0; x < r.width; x += 1) {
        const index = (r.y + y) * grid.width + r.x + x;
        if (grid.fixed[index] !== 0) continue;
        const rid = grid.values[index]!;
        if (grid.roles[rid]?.kind !== 'ramp') continue;
        const delta = painterlyToneAt(r.direction, x, y, r.width, r.height) - 2;
        paint(
          grid,
          r.x + x,
          r.y + y,
          rid,
          Math.max(0, Math.min(4, grid.tones[index]! + delta)) as PaintTone,
        );
      }
    }
  }
};

const runOneStatement = (
  statement: ChartStatement,
  state: ChartRunState,
  regions: readonly TextureRegion[],
  compose: ComposeContext,
  root: boolean,
): boolean => {
  if (statement.kind === 'property') return true;
  if (statement.kind === 'mask') {
    if (!root) {
      compose.report.report(
        statement.span,
        'asset.texture.invalid-face',
        'A mask belongs only to chart scope.',
      );
      return false;
    }
    return true;
  }
  if (statement.kind === 'pattern') {
    return applyPatternStatement(
      statement,
      `${compose.surfaceKey}\u0000${state.chart.id}`,
      state.stampSeen,
      regions,
      compose.prepared,
      compose.context,
      state.grid,
      compose.scene,
      compose.report,
    );
  }
  if (statement.kind === 'stamp') {
    state.stampSeen = true;
    if (state.chart.layout === 'box' && root) {
      compose.report.report(
        statement.span,
        'asset.texture.invalid-scope',
        'Box stamp placement must belong to a face scope.',
      );
      return false;
    }
    const region = regions[0];
    if (region === undefined) return false;
    compose.usedStamps.add(statement.id);
    stampUse(
      statement,
      region,
      compose.prepared.stamps,
      compose.context,
      compose.prepared.palette,
      state.grid,
      compose.report,
    );
    return true;
  }
  if (statement.kind === 'face') return applyFaceStatement(statement, state, compose, root);
  return true;
};

const runSubStatements = (
  statements: readonly ChartStatement[],
  state: ChartRunState,
  regions: readonly TextureRegion[],
  compose: ComposeContext,
  root: boolean,
): boolean => {
  let valid = true;
  for (const statement of statements) {
    if (!runOneStatement(statement, state, regions, compose, root)) valid = false;
  }
  return valid;
};

const validateFaceProps = (
  statement: FaceStatement,
  region: TextureRegion,
  state: ChartRunState,
  compose: ComposeContext,
): Readonly<{ readonly ok: boolean; readonly mirror: ProgramProperty | undefined }> => {
  const byName = new Map<string, ProgramProperty>();
  for (const entry of statement.statements) {
    if (entry.kind !== 'property') continue;
    if (byName.has(entry.name)) {
      compose.report.report(
        entry.span,
        'asset.texture.duplicate-property',
        `Duplicate face property "${entry.name}".`,
      );
      return { ok: false, mirror: undefined };
    }
    byName.set(entry.name, entry);
  }
  const grain = readGrainModeProperty(statement.statements, compose.report);
  if (grain === null) return { ok: false, mirror: undefined };
  if (grain !== undefined) state.faceGrain.set(region, grain);
  const fillProp = byName.get('fill');
  if (
    fillProp !== undefined &&
    !applyFaceFill(fillProp, region, compose.prepared.palette, state.grid, compose.report)
  ) {
    return { ok: false, mirror: undefined };
  }
  return { ok: true, mirror: byName.get('mirror') };
};

const applyFaceStatement = (
  statement: FaceStatement,
  state: ChartRunState,
  compose: ComposeContext,
  root: boolean,
): boolean => {
  if (state.chart.layout !== 'box' || !root) {
    compose.report.report(
      statement.span,
      'asset.texture.invalid-scope',
      'Face scopes are only valid inside box charts.',
    );
    return false;
  }
  if (state.faceSeen.has(statement.direction)) {
    compose.report.report(
      statement.span,
      'asset.texture.duplicate-face',
      'A box chart may declare each face scope only once.',
    );
    return false;
  }
  state.faceSeen.add(statement.direction);
  const region = state.regions.find((candidate) => candidate.direction === statement.direction);
  if (region === undefined) {
    compose.report.report(
      statement.span,
      'asset.texture.invalid-scope',
      'Box face has no geometry-owned region.',
    );
    return false;
  }
  const checked = validateFaceProps(statement, region, state, compose);
  if (!checked.ok) return false;
  if (checked.mirror !== undefined) {
    state.deferredMirrors.push({ statement, region, prop: checked.mirror });
    return true;
  }
  return runSubStatements(statement.statements, state, [region], compose, false);
};

const applyDeferredMirrors = (state: ChartRunState, compose: ComposeContext): boolean => {
  const mirroredDirs = new Set(state.deferredMirrors.map((entry) => entry.statement.direction));
  for (const item of state.deferredMirrors) {
    const srcName = item.prop.value.kind === 'name' ? item.prop.value.value : '';
    if (mirroredDirs.has(srcName as FaceStatement['direction'])) {
      compose.report.report(
        item.prop.value.span,
        'asset.texture.invalid-mirror',
        'Face mirror cannot target another mirrored face.',
      );
      return false;
    }
    if (
      !copyMirroredFace(
        item.prop,
        item.statement.direction,
        item.region,
        state.regions,
        state.grid,
        compose.report,
      )
    ) {
      return false;
    }
    if (!runSubStatements(item.statement.statements, state, [item.region], compose, false))
      return false;
  }
  return true;
};

const buildChartCurvature = (
  chartKey: string,
  chart: PreparedChart,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  renderMode: 'default' | 'emissive',
): ChartCurvatureMask | undefined => {
  const bakeContactAo = renderMode === 'default' && scene !== undefined;
  if (chart.pbr.edgeWear <= 0 && !bakeContactAo) return undefined;
  const bentAo = bakeContactAo
    ? computeBentAoForChart(chartKey, chart.abiWidth, chart.abiHeight, chart.regions, scene)
    : undefined;
  if (chart.pbr.edgeWear <= 0 && bentAo === undefined) return undefined;
  return bakeChartCurvatureMask(
    chart.abiWidth,
    chart.abiHeight,
    chart.regions.map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      isBoxFace: chart.chart.layout === 'box',
      density: r.density,
    })),
    grid.ao,
    bentAo,
  );
};

const applyChartCoverage = (grid: PaintGrid, coverage: string): void => {
  for (let index = 0; index < coverage.length; index += 1) {
    if (coverage[index] === '0') {
      grid.fixed[index] = 1;
      grid.values[index] = 0;
      grid.tones[index] = 0;
    }
  }
};

const applyToneAndGrain = (
  grid: PaintGrid,
  chart: PreparedChart,
  modeFor: (region: TextureRegion) => GrainMode,
  seed: number,
  compose: ComposeContext,
): boolean => {
  if (compose.prepared.renderMode === 'emissive') {
    if (compose.prepared.tone === 'voxel') applyVoxelTone(grid, chart.regions);
    else if (compose.prepared.tone === 'painterly') applyPainterlyTone(grid, chart.regions);
    applyAoToGrid(grid);
  }
  return applyGrainModes(
    grid,
    chart.regions,
    modeFor,
    seed,
    chart.paintKey,
    compose.report.path,
    compose.prepared.grain.span,
    propertyIssue(compose.report),
  );
};

const finalizeChartResult = (
  chart: PreparedChart,
  grid: PaintGrid,
  baseRoleId: number,
  faceGrain: ReadonlyMap<TextureRegion, GrainMode>,
  chartGrain: GrainMode | undefined,
  compose: ComposeContext,
  detailKey: string,
): Readonly<{
  readonly telemetry: ChartAuthoringTelemetry;
  readonly pbrGrid: ChartPbrGridEntry;
}> | null => {
  if (chart.coverage !== null) applyChartCoverage(grid, chart.coverage);
  const fallbackGrain = chartGrain ?? compose.prepared.grain.algorithm;
  const modeFor = (region: TextureRegion): GrainMode => faceGrain.get(region) ?? fallbackGrain;
  const telemetry = snapshotChartPreGrain(
    chart.chart.id,
    chart.chart.layout,
    grid,
    chart.regions,
    baseRoleId,
    modeFor,
  );
  const authoredSides = grid.gradientSide;
  delete grid.gradientSide;
  const seed = compose.grainSeed();
  if (seed === null || !applyToneAndGrain(grid, chart, modeFor, seed, compose)) return null;
  const { layers, prepared } = compose;
  const { emitDetail, emitGutter } = createChartDetailEmitter(
    chart,
    prepared.width,
    prepared.height,
    prepared.backgroundAlpha,
    detailKey,
    layers.emitDetail,
  );
  const curvature = buildChartCurvature(
    `${compose.surfaceKey}\u0000${chart.chart.id}`,
    chart,
    grid,
    compose.scene,
    prepared.renderMode,
  );
  const ok =
    gridDetails(grid, detailKey, chart.origin[0], chart.origin[1], emitDetail) &&
    emitGutter() &&
    emitGutterAlphaMasks(
      `${detailKey}:coverage`,
      chart,
      prepared.width,
      prepared.height,
      prepared.backgroundAlpha,
      layers.emitMask,
    );
  if (!ok) {
    compose.report.report(
      chart.chart.span,
      'asset.texture-budget',
      'Texture raster layers exceed the bounded detail budget.',
    );
    return null;
  }
  return Object.freeze({
    telemetry: Object.freeze({
      ...telemetry,
      tonalArea: tonalArea(grid, chart.regions, authoredSides),
    }),
    pbrGrid: {
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      pbr: chart.pbr,
      grid,
      regions: chart.regions,
      regionGrainModes: chart.regions.map(modeFor),
      seed: (seed ^ hashText(chart.paintKey)) >>> 0,
      autoPacked: chart.autoPacked,
      isCutout: isCutoutChart(chart, prepared.backgroundAlpha),
      ...(curvature ? { curvature } : {}),
    },
  });
};

const applyChart = (
  chart: PreparedChart,
  compose: ComposeContext,
  owner: string,
): ReturnType<typeof finalizeChartResult> => {
  const grid = compose.createGrid(chart.abiWidth, chart.abiHeight);
  const baseRoleId = roleId(grid, chart.fillRole);
  if (baseRoleId === null) throw new Error(`Missing prepared chart fill ${chart.fillRole}`);
  fill(grid, 0, 0, chart.abiWidth, chart.abiHeight, baseRoleId, 2);
  const chartGrain = readGrainModeProperty(chart.chart.statements, compose.report);
  if (chartGrain === null) return null;
  const state: ChartRunState = {
    chart: chart.chart,
    regions: chart.regions,
    grid,
    faceSeen: new Set<string>(),
    faceGrain: new Map<TextureRegion, GrainMode>(),
    deferredMirrors: [],
    stampSeen: false,
  };
  if (
    !runSubStatements(chart.chart.statements, state, chart.regions, compose, true) ||
    compose.report.bad
  ) {
    return null;
  }
  if (!applyDeferredMirrors(state, compose) || compose.report.bad) return null;
  return finalizeChartResult(chart, grid, baseRoleId, state.faceGrain, chartGrain, compose, owner);
};

const readGrainSeed = (
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | null => {
  const seed =
    prepared.grain.seed === null
      ? 0n
      : readInteger(
          prepared.grain.seed.value,
          context,
          'plain',
          report.path,
          propertyIssue(report),
          prepared.grain.seed.span,
        );
  if (seed === null || seed < 0n || seed > 0xffffffffn) {
    report.report(
      prepared.grain.seed?.value.span ?? prepared.grain.span,
      'asset.texture.invalid-grain',
      'Grain seed must be an unsigned 32-bit integer.',
    );
    return null;
  }
  return Number(seed);
};

export const composeTextureCharts = (
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  owner: string,
  report: TextureReporter,
  surfaceKey = owner,
  scene?: TextureSceneContext,
  paintUses?: ReadonlyMap<string, number>,
): Readonly<{
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly chartTelemetry: readonly ChartAuthoringTelemetry[];
  readonly pbr?: TexturePbrMaterial;
}> | null => {
  const layers = createAtlasLayers();
  const chartTelemetry: ChartAuthoringTelemetry[] = [];
  const pbrGrids: ChartPbrGridEntry[] = [];
  const charts = Object.create(null) as Record<string, AssetTextureChartPlan>;
  const compose: ComposeContext = {
    layers,
    surfaceKey,
    prepared,
    context,
    scene,
    report,
    createGrid: createPaintGridFactory(prepared.palette),
    usedStamps: new Set<string>(),
    grainSeed: createLazyValue(() => readGrainSeed(prepared, context, report)),
  };
  for (const chart of prepared.charts) {
    const key = chart.paintKey;
    const detailKey = (paintUses?.get(key) ?? 1) > 1 ? owner + ':@:' + key : key;
    const result = applyChart(chart, compose, detailKey);
    if (result === null) return null;
    chartTelemetry.push(result.telemetry);
    pbrGrids.push(result.pbrGrid);
    charts[chart.chart.id] = Object.freeze({
      id: chart.chart.id,
      layout: chart.chart.layout,
      origin: chart.origin,
      width: chart.abiWidth,
      height: chart.abiHeight,
      density: prepared.density,
      coverage: chart.coverage,
      span: chart.chart.span,
    });
  }
  let unused = false;
  for (const [name, stamp] of prepared.stamps) {
    if (compose.usedStamps.has(name)) continue;
    report.report(
      stamp.span ?? report.owner,
      'asset.texture.unused-stamp',
      `Stamp "${name}" is declared but never placed on any chart or face.`,
    );
    unused = true;
  }
  if (unused) return null;
  const pbr = synthesizeAtlasPbr(
    prepared.width,
    prepared.height,
    pbrGrids,
    prepared.defaultPbr,
    prepared.renderMode,
  );
  return Object.freeze({
    details: Object.freeze(layers.details),
    masks: Object.freeze(layers.masks),
    charts: Object.freeze(charts),
    chartTelemetry: Object.freeze(chartTelemetry),
    ...(pbr ? { pbr } : {}),
  });
};
