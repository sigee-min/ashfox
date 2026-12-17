import { add3, cross3, scale3, sub3 } from '../../../../math/vec3';
import { cylinderTexelToLocal } from '../../../../model/cylinderLayout';
import type { Vec3 } from '../../../../model/identity';
import { canonicalRotatePoint } from '../../../../model/transform';
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureGrain,
} from '../../../../project/program/syntax/contract';
import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import { MAX_TEXTURE_WORK } from '../../../../textures/limits';
import type {
  InstantiatedAssetIr,
  InstantiatedGeometryNode,
  InstantiatedGeometryProperty,
} from '../ir';
import {
  boxSurfacePoint,
  sampleBudget,
  type FaceDirection,
  type PaintGrid,
  type TextureRegion,
  type TextureSceneContext,
  type TextureStamp,
} from './raster';
import {
  properties,
  propertyIssue,
  readBoundedRatio,
  type BoneTransform,
  type PlaneBasisSpec,
  type SceneObb,
  type TextureExpressionContext,
  type TextureReporter,
} from './contract';
import { type PaletteRole } from './palette';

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

export type PatternStatement = Extract<
  ProgramTextureChart['statements'][number],
  { kind: 'pattern' }
>;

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

export const applyAoPattern = (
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

export const computeBentAoForChart = (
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
