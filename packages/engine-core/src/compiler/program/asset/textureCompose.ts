import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { createLazyValue } from '../../../lazy';
import {
  cylinderLocalBounds,
  distanceToObb,
  rotateDirByChain,
  transformPointByChain,
  worldAabbFromBasis,
  type TransformLink,
} from '../../../math/obb';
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
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureGrain,
} from '../../../project/program/syntax/contract';
import { PBR_KEYS, PBR_PROPERTY } from '../../../project/program/syntax/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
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
  forEachMutableRampTexel,
  gridDetails,
  hashText,
  maskFor,
  paint,
  properties,
  readBoundedRatio,
  readGrainModeProperty,
  readInteger,
  readRole,
  readTexelVector,
  roleId,
  sampleBudget,
  stampUse,
  type AssetTextureChartPlan,
  type AtlasLayers,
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

const vecProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  len: 2 | 3,
): readonly number[] | null => {
  const entry = props.find((p) => p.name === name);
  if (entry?.value.kind !== 'vector' || entry.value.values.length !== len) return null;
  const nums = entry.value.values.map((v) => numVal(v.value));
  return nums.every(Number.isFinite) ? nums : null;
};

const vec3Prop = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  fallback: Vec3,
): Vec3 => {
  const nums = vecProp(props, name, 3);
  return nums ? [nums[0]!, nums[1]!, nums[2]!] : fallback;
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

const buildSceneObb = (
  id: string,
  chartKey: string | null,
  origin: Vec3,
  pivot: Vec3,
  position: Vec3,
  rotation: Vec3,
  ancestors: readonly TransformLink[],
  localCenter: Vec3,
  half: Vec3,
  basis: readonly [Vec3, Vec3, Vec3],
  planeBasis?: PlaneBasisSpec,
): SceneObb => {
  const chain: readonly TransformLink[] = [
    { origin: add3(pivot, position), rotation },
    ...ancestors,
  ];
  const center = transformPointByChain(localCenter, chain);
  const ax = rotateDirByChain(basis[0], chain);
  const ay = rotateDirByChain(basis[1], chain);
  const az = rotateDirByChain(basis[2], chain);
  return {
    id,
    chartKey,
    origin,
    pivot,
    chain,
    ...(planeBasis ? { planeBasis } : {}),
    center,
    half,
    ax,
    ay,
    az,
    ...worldAabbFromBasis(center, ax, ay, az, half),
  };
};

const UNIT_BASIS: readonly [Vec3, Vec3, Vec3] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

const buildBoxObb = (
  node: InstantiatedGeometryNode,
  chartKey: string | null,
  offset: Vec3,
  ancestors: readonly TransformLink[],
  origin: Vec3,
  size: Vec3,
  inflate: number,
): SceneObb => {
  const pivot = add3(vec3Prop(node.properties, 'pivot', [0, 0, 0]), offset);
  return buildSceneObb(
    node.id,
    chartKey,
    origin,
    pivot,
    vec3Prop(node.properties, 'offset', [0, 0, 0]),
    vec3Prop(node.properties, 'rotate', [0, 0, 0]),
    ancestors,
    sub3([origin[0] + size[0] / 2, origin[1] + size[1] / 2, origin[2] + size[2] / 2], pivot),
    [size[0] / 2 + inflate, size[1] / 2 + inflate, size[2] / 2 + inflate],
    UNIT_BASIS,
  );
};

const buildCylinderObb = (
  node: InstantiatedGeometryNode,
  chartKey: string | null,
  offset: Vec3,
  ancestors: readonly TransformLink[],
): SceneObb => {
  const org = add3(vec3Prop(node.properties, 'at', [0, 0, 0]), offset);
  const radius = scalarProp(node.properties, 'radius', 1);
  const radiusTop = scalarProp(node.properties, 'radius_top', radius);
  const height = scalarProp(node.properties, 'height', 1);
  const axis = node.axis ?? 'y';
  const [from, to] = cylinderLocalBounds(org, radius, radiusTop, height, axis);
  return {
    ...buildBoxObb(node, chartKey, offset, ancestors, from, sub3(to, from), 0),
    cylinder: {
      origin: org,
      radius,
      radiusTop,
      height,
      sides: scalarProp(node.properties, 'sides', 8),
      axis,
    },
  };
};

const buildPlaneObb = (
  node: InstantiatedGeometryNode,
  chartKey: string | null,
  offset: Vec3,
  ancestors: readonly TransformLink[],
): SceneObb | null => {
  const size2 = vecProp(node.properties, 'size', 2);
  if (size2 === null) return null;
  const rawOrigin = vec3Prop(node.properties, 'at', [0, 0, 0]);
  const pivot = vec3Prop(node.properties, 'pivot', [0, 0, 0]);
  const u = vec3Prop(node.properties, 'u_axis', [1, 0, 0]);
  const v = vec3Prop(node.properties, 'v_axis', [0, 1, 0]);
  const normal = cross3(u, v);
  const half: Vec3 = [size2[0]! / 2, size2[1]! / 2, 0.02];
  const localCenter = add3(
    add3(scale3(u, half[0] - pivot[0]), scale3(v, half[1] - pivot[1])),
    scale3(normal, -pivot[2]),
  );
  return buildSceneObb(
    node.id,
    chartKey,
    rawOrigin,
    pivot,
    add3(rawOrigin, offset),
    vec3Prop(node.properties, 'rotate', [0, 0, 0]),
    ancestors,
    localCenter,
    half,
    [u, v, normal],
    { u, v, normal },
  );
};

const buildNodeObb = (
  node: InstantiatedGeometryNode,
  offset: Vec3,
  ancestors: readonly TransformLink[],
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
  ancestors: readonly TransformLink[],
  out: SceneObb[],
): void => {
  for (const node of nodes) {
    const vis = node.properties.find((p) => p.name === 'visible');
    if (vis?.value.kind === 'boolean' && !vis.value.value) continue;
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
    const local = add3(add3(scale3(u, su), scale3(v, sv)), scale3(normal, -obb.pivot[2]));
    return {
      point: transformPointByChain(local, obb.chain),
      normal: rotateDirByChain(normal, obb.chain),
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
      point: transformPointByChain(sub3(surface.point, obb.pivot), obb.chain),
      normal: rotateDirByChain(surface.normal, obb.chain),
    };
  }
  return {
    point: transformPointByChain(
      sub3(add3(obb.origin, boxSurfacePoint(region, x, y)), obb.pivot),
      obb.chain,
    ),
    normal: rotateDirByChain(FACE_NORMALS[dir], obb.chain),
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
  const [minX, minY, minZ] = [
    owner.aabbMin[0] - pad,
    owner.aabbMin[1] - pad,
    owner.aabbMin[2] - pad,
  ];
  const [maxX, maxY, maxZ] = [
    owner.aabbMax[0] + pad,
    owner.aabbMax[1] + pad,
    owner.aabbMax[2] + pad,
  ];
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

const nearestObbDistance = (
  surface: Readonly<{ readonly point: Vec3; readonly normal: Vec3 }>,
  offset: number,
  hasBack: boolean,
  obbs: readonly SceneObb[],
  radius: number,
): number => {
  const [px, py, pz] = surface.point;
  const [nx, ny, nz] = [
    surface.normal[0] * offset,
    surface.normal[1] * offset,
    surface.normal[2] * offset,
  ];
  let nearest = Infinity;
  for (const other of obbs) {
    const front = distanceToObb(px + nx, py + ny, pz + nz, other, radius);
    const dist = hasBack
      ? Math.min(front, distanceToObb(px - nx, py - ny, pz - nz, other, radius))
      : front;
    if (dist < nearest) nearest = dist;
    if (nearest === 0) break;
  }
  return nearest;
};

const readAoRadius = (
  entry: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | null => {
  if (entry === undefined) return 1.5;
  const val = context.evaluate(entry.value);
  if (val?.kind !== 'number' || (val.value.unit !== 'unit' && val.value.unit !== 'texel')) {
    return report.fail(
      entry.value.span,
      'asset.texture.invalid-pattern',
      'AO radius requires a unit or texel scalar.',
    );
  }
  const num = numVal(val.value);
  if (!Number.isFinite(num) || num <= 0 || num > 16) {
    return report.fail(
      entry.value.span,
      'asset.texture.invalid-pattern',
      'AO radius must be positive and at most 16.',
    );
  }
  return num;
};

const aoStepFor = (nearest: number, radius: number, strength: number): number => {
  if (nearest >= radius) return 0;
  const factor = strength * (1 - nearest / radius);
  return factor >= 0.55 ? 2 : factor >= 0.2 ? 1 : 0;
};

const applyAoRegion = (
  grid: PaintGrid,
  r: TextureRegion,
  owner: SceneObb,
  hasBack: boolean,
  nearby: readonly SceneObb[],
  radius: number,
  strength: number,
): void => {
  for (let y = 0; y < r.height; y += 1) {
    for (let x = 0; x < r.width; x += 1) {
      const nearest = nearestObbDistance(
        texelSurfaceAndNormal(owner, r, x, y),
        CONTACT_PROBE_OFFSET,
        hasBack,
        nearby,
        radius,
      );
      const step = aoStepFor(nearest, radius, strength);
      const idx = (r.y + y) * grid.width + r.x + x;
      if (step > grid.ao[idx]!) grid.ao[idx] = step;
    }
  }
};

const applyAoPattern = (
  statement: PatternStatement,
  entries: ReadonlyMap<string, ProgramProperty>,
  chartKey: string,
  regions: readonly TextureRegion[],
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  const strength = readBoundedRatio(entries.get('strength'), 0.8, 'AO strength', context, report);
  const radius = readAoRadius(entries.get('radius'), context, report);
  if (strength === null || radius === null) return false;
  const owner = scene?.byChart.get(chartKey)?.[0];
  const nearby = collectAoNeighbors(owner, scene, radius, regions, 'contact');
  if (nearby === null) {
    return report.reject(
      statement.span,
      'asset.texture-budget',
      'Contact AO exceeds the bounded work budget.',
    );
  }
  if (owner === undefined || nearby.length === 0) return true;
  const hasBack = owner.planeBasis !== undefined;
  for (const r of regions) applyAoRegion(grid, r, owner, hasBack, nearby, radius, strength);
  return true;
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
  for (const r of regions) {
    for (let y = 0; y < r.height; y += 1) {
      for (let x = 0; x < r.width; x += 1) {
        const d = nearestObbDistance(
          texelSurfaceAndNormal(owner, r, x, y),
          BENT_PROBE_OFFSET,
          false,
          nearby,
          radius,
        );
        out[(r.y + y) * width + r.x + x] = d >= radius ? 0 : 1 - d / radius;
      }
    }
  }
  return out;
};

// ── Pattern statement dispatch ───────────────────────────────────────────────────────────────

const readBlotchSettings = (
  statement: PatternStatement,
  entries: ReadonlyMap<string, ProgramProperty>,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  report: TextureReporter,
): PatternSettings | null => {
  const paintProp = entries.get('paint');
  const densityProp = entries.get('density');
  if (paintProp === undefined || densityProp === undefined) {
    return report.fail(
      statement.span,
      'asset.texture.missing-property',
      'Blotch pattern is incomplete.',
    );
  }
  const selected = readRole(paintProp.value, palette, true, report, paintProp.span);
  const scaleProp = entries.get('scale');
  const scaleVec = scaleProp
    ? readTexelVector(scaleProp.value, context, 3, report, scaleProp.span)
    : [1, 1, 1];
  const densityEval = context.evaluate(densityProp.value, 'ratio');
  const densityValue =
    densityEval?.kind === 'number' &&
    densityEval.value.unit === 'ratio' &&
    densityEval.value.denominator > 0n
      ? { numerator: densityEval.value.numerator, denominator: densityEval.value.denominator }
      : report.fail(
          densityProp.value.span ?? densityProp.span,
          'asset.texture.invalid-ratio',
          'Pattern density requires a ratio.',
        );
  const phaseProp = entries.get('phase');
  const phaseValue = phaseProp
    ? readInteger(phaseProp.value, context, 'plain', report, phaseProp.span)
    : 0n;
  if (selected === null || scaleVec === null || densityValue === null || phaseValue === null) {
    return null;
  }
  const scale: readonly [number, number, number] = [scaleVec[0]!, scaleVec[1]!, scaleVec[2]!];
  if (
    !scale.every((v) => v >= 1 && v <= 128) ||
    phaseValue < 0n ||
    phaseValue > 0xffffffffn ||
    densityValue.numerator < 0n ||
    densityValue.numerator > densityValue.denominator
  ) {
    return report.fail(
      statement.span,
      'asset.texture.invalid-pattern',
      'Blotch settings are outside their closed bounds.',
    );
  }
  return { paint: selected.name, scale, density: densityValue, phase: Number(phaseValue) };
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
    return report.reject(
      statement.span,
      'asset.texture.order',
      'Procedural patterns must precede stamp placement.',
    );
  }
  const schema = modelSchemas.patterns[statement.algorithm] ?? modelSchemas.patterns.blotch!;
  const entries = properties(
    statement.properties,
    Object.keys(schema.fields),
    statement.span,
    report,
  );
  if (entries === null) return false;
  if (statement.algorithm === 'gradient') {
    return applyGradientPattern(
      statement,
      entries,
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
    return applyBorderPattern(statement, entries, regions, prepared.palette, context, grid, report);
  }
  if (statement.algorithm === 'stripe') {
    return applyStripePattern(statement, entries, regions, prepared.palette, context, grid, report);
  }
  if (statement.algorithm === 'ao') {
    return applyAoPattern(statement, entries, chartKey, regions, context, grid, scene, report);
  }
  if (statement.algorithm === 'edge') {
    return applyEdgePattern(statement, entries, regions, context, grid, report);
  }
  const settings = readBlotchSettings(statement, entries, prepared.palette, context, report);
  return settings !== null && applyPattern(grid, regions, settings, report, statement.span);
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
  const { abiWidth: w, abiHeight: h } = chart;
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
    if (
      !emit(
        Object.freeze({
          id: `${owner}:bleed:${tag}:${i}`,
          color: span.color,
          alpha: 255,
          x: span.x - extendLeft,
          y: targetY,
          width: span.width + extendLeft + extendRight,
          height: 1,
        }),
      )
    ) {
      return false;
    }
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
    if (
      !emit(
        Object.freeze({
          id: `${owner}:bleed:${tag}:${row}`,
          color,
          alpha: 255,
          x: targetX,
          y: oy + row,
          width: 1,
          height: end - row,
        }),
      )
    ) {
      return false;
    }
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
  const { abiWidth: w, abiHeight: h } = chart;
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
  bit: number,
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
    if ((covered[j]! & bit) === 0) area += 1;
    covered[j] = covered[j]! | bit;
  }
  return area;
};

const recordTonalBand = (
  bands: TonalBands,
  grid: PaintGrid,
  i: number,
  interior: boolean,
  covered: Uint8Array,
  bit: number,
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
  const area = interior ? matchPatch2x2(grid, i, covered, bit, sides) : null;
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
  r: TextureRegion,
): number => {
  const start: TonalBands = new Map();
  const end: TonalBands = new Map();
  for (let y = 0; y < r.height; y += 1) {
    for (let x = 0; x < r.width; x += 1) {
      const i = (y + r.y) * grid.width + x + r.x;
      const interior = x + 1 < r.width && y + 1 < r.height;
      recordTonalBand(roles[grid.values[i]!]!, grid, i, interior, covered, 1);
      if (sides?.[i])
        recordTonalBand(sides[i] === 1 ? start : end, grid, i, interior, covered, 2, sides);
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
  const roles: TonalBands[] = grid.roles.map(() => new Map());
  let gradients = 0;
  for (const r of regions) gradients += sampleTonalFace(grid, covered, roles, sides, r);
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

const recordTexelCount = (
  grid: PaintGrid,
  idx: number,
  baseRoleId: number,
  roles: Set<number>,
  counts: [number, number, number, number],
): void => {
  const role = grid.values[idx]!;
  if (role === 0) return;
  counts[0] += 1;
  roles.add(role);
  const hasAo = grid.ao[idx]! > 0;
  if (hasAo) counts[2] += 1;
  if (grid.fixed[idx] !== 0) counts[3] += 1;
  if (role !== baseRoleId || hasAo) counts[1] += 1;
};

const accumulateRegionCounts = (
  grid: PaintGrid,
  r: TextureRegion,
  baseRoleId: number,
  roles: Set<number>,
  counts: [number, number, number, number],
): void => {
  for (let y = 0; y < r.height; y += 1) {
    for (let x = 0; x < r.width; x += 1) {
      recordTexelCount(grid, (r.y + y) * grid.width + r.x + x, baseRoleId, roles, counts);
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
  const counts: [number, number, number, number] = [0, 0, 0, 0];
  const roles = new Set<number>();
  const regionGrainModes: Record<string, GrainMode> = {};
  const faceSymmetry: Record<string, number> = {};
  for (const r of regions) {
    const key: FaceDirection | 'flat' = r.direction ?? 'flat';
    regionGrainModes[key] = modeFor(r);
    faceSymmetry[key] = faceSymmetryRatio(grid, r);
    accumulateRegionCounts(grid, r, baseRoleId, roles, counts);
  }
  return freeze({
    id,
    layout,
    visibleTexels: counts[0],
    authoredDeltaTexels: counts[1],
    aoTexels: counts[2],
    protectedTexels: counts[3],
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
    !hasGutterMargin(entry.origin, w, h, atlasWidth, atlasHeight)
  )
    return;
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
    if (orm || strength > 0) {
      samplePbrRegion(width, entry, region, grain, orm, ormAo, strength > 0 ? heights : undefined);
    }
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
  forEachMutableRampTexel(grid, regions, (r, x, y, idx, rid) => {
    const delta = painterlyToneAt(r.direction, x, y, r.width, r.height) - 2;
    paint(
      grid,
      r.x + x,
      r.y + y,
      rid,
      Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone,
    );
  });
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
    return (
      root ||
      compose.report.reject(
        statement.span,
        'asset.texture.invalid-face',
        'A mask belongs only to chart scope.',
      )
    );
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
      return compose.report.reject(
        statement.span,
        'asset.texture.invalid-scope',
        'Box stamp placement must belong to a face scope.',
      );
    }
    const region = regions[0];
    if (region === undefined) return false;
    compose.usedStamps.add(statement.id);
    stampUse(
      statement,
      region,
      compose.prepared.stamps,
      compose.context,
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
    return compose.report.reject(
      statement.span,
      'asset.texture.invalid-scope',
      'Face scopes are only valid inside box charts.',
    );
  }
  if (state.faceSeen.has(statement.direction)) {
    return compose.report.reject(
      statement.span,
      'asset.texture.duplicate-face',
      'A box chart may declare each face scope only once.',
    );
  }
  state.faceSeen.add(statement.direction);
  const region = state.regions.find((c) => c.direction === statement.direction);
  if (region === undefined) {
    return compose.report.reject(
      statement.span,
      'asset.texture.invalid-scope',
      'Box face has no geometry-owned region.',
    );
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
  const mirroredDirs = new Set(state.deferredMirrors.map((e) => e.statement.direction));
  for (const item of state.deferredMirrors) {
    const srcName = item.prop.value.kind === 'name' ? item.prop.value.value : '';
    if (mirroredDirs.has(srcName as FaceStatement['direction'])) {
      return compose.report.reject(
        item.prop.value.span,
        'asset.texture.invalid-mirror',
        'Face mirror cannot target another mirrored face.',
      );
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
    )
      return false;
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
    compose.prepared.grain.span,
    compose.report,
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
  if (chart.coverage !== null) {
    for (let i = 0; i < chart.coverage.length; i += 1) {
      if (chart.coverage[i] === '0') {
        grid.fixed[i] = 1;
        grid.values[i] = 0;
        grid.tones[i] = 0;
      }
    }
  }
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
    return compose.report.fail(
      chart.chart.span,
      'asset.texture-budget',
      'Texture raster layers exceed the bounded detail budget.',
    );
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
  )
    return null;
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
      : readInteger(prepared.grain.seed.value, context, 'plain', report, prepared.grain.seed.span);
  if (seed === null || seed < 0n || seed > 0xffffffffn) {
    return report.fail(
      prepared.grain.seed?.value.span ?? prepared.grain.span,
      'asset.texture.invalid-grain',
      'Grain seed must be an unsigned 32-bit integer.',
    );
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
