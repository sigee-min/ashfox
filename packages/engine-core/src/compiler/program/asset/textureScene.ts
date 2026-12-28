import { compareText } from '@ashfox/internal-contracts';
import {
  cylinderLocalBounds,
  distanceToObb,
  rotateDirByChain,
  transformPointByChain,
  worldAabbFromBasis,
  type TransformLink,
} from '../../../math/obb';
import { add3, cross3, scale3, sub3 } from '../../../math/vec3';
import { cylinderChartBox, cylinderTexelToLocal } from '../../../model/cylinderLayout';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { MAX_TEXTURE_WORK, TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { forEachRect, groupBy } from '../../rasterKernel';
import {
  ASSET_BUDGET,
  fractionToFloat,
  geometryProp,
  geometrySizeMessage,
  isBoxGeometryKind,
  isSurfaceGeometryKind,
  positiveIntegral,
  readCylinderDimensions,
  type AssetIssue,
  type InstantiatedAssetIr,
  type InstantiatedGeometryNode,
  type InstantiatedGeometryProperty,
} from './ir';
import { readBoundedRatio, sampleBudget } from './textureBinding';
import {
  boxSurfacePoint,
  type PatternApplyCtx,
  type PlaneBasisSpec,
  type SceneObb,
  type TextureRegion,
  type TextureSceneContext,
} from './textureRaster';
import { readExactScalar, type AssetValue, type CanonicalBoundary } from './value';

const ZERO3: Vec3 = [0, 0, 0];
const UNIT_BASIS: readonly [Vec3, Vec3, Vec3] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const CONTACT_PROBE_OFFSET = 0.08;
const BENT_PROBE_OFFSET = 0.2;
const BENT_AO_RADIUS = 1.6;
const SURFACE_COST = 6;

const vecProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  len: 2 | 3,
): readonly number[] | null => {
  const value = geometryProp(props, name);
  if (value?.kind !== 'vector' || value.values.length !== len) return null;
  const nums = value.values.map((v) => fractionToFloat(v.value));
  return nums.every(Number.isFinite) ? nums : null;
};

const vec3Prop = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
  fb = ZERO3,
): Vec3 => {
  const nums = vecProp(props, name, 3);
  return nums ? [nums[0]!, nums[1]!, nums[2]!] : fb;
};

const scalarProp = (props: readonly InstantiatedGeometryProperty[], name: string, fb: number) => {
  const value = geometryProp(props, name);
  if (value?.kind !== 'number') return fb;
  const val = fractionToFloat(value.value);
  return Number.isFinite(val) ? val : fb;
};

// ── Geometry usage collection ────────────────────────────────────────────────────────────────

const TEXTURE_SIZE_BOUNDARY: CanonicalBoundary = {
  minimum: 1,
  maximum: TEXTURE_MAX_RESOLUTION,
  integral: true,
};

export interface CollectedUsage {
  readonly paint?: Pick<InstantiatedGeometryNode, 'id' | 'patches'>;
  readonly surfaceKey: string;
  readonly path: string;
  readonly chart: string;
  readonly shape: Readonly<
    | { readonly kind: 'box'; readonly size: readonly [number, number, number] }
    | { readonly kind: 'flat'; readonly size: readonly [number, number] }
  >;
  readonly span: SourceSpan;
}

export const compareUsage = (left: CollectedUsage, right: CollectedUsage): number =>
  compareText(left.surfaceKey, right.surfaceKey) ||
  compareText(left.chart, right.chart) ||
  compareText(left.path, right.path) ||
  left.span.start.offset - right.span.start.offset ||
  compareText(JSON.stringify(left.shape), JSON.stringify(right.shape));

const collectSurfaceNodeUsage = (
  node: InstantiatedGeometryNode,
  issue: AssetIssue,
): CollectedUsage | null => {
  const { sourcePath: path, span } = node;
  const fail = (s: SourceSpan, msg: string, code = 'asset.texture.geometry-size') => (
    issue(path, s, code, msg),
    null
  );
  const readUnit = (v: AssetValue | undefined, b: CanonicalBoundary, s: SourceSpan, msg: string) =>
    readExactScalar(v, 'unit', b, s, 'asset.texture.geometry-size', msg, (c, m) =>
      issue(path, s, c, m),
    );
  const makeUsage = (shape: CollectedUsage['shape'], useSpan: SourceSpan): CollectedUsage => ({
    surfaceKey: node.surface!.surface.key,
    path,
    chart: node.surface!.chart,
    ...(node.patches ? { paint: { id: node.id, patches: node.patches } } : {}),
    shape,
    span: useSpan,
  });
  if (node.kind === 'cylinder') {
    const dims = readCylinderDimensions(
      (name, minimum) =>
        readUnit(
          geometryProp(node.properties, name),
          { minimum, maximum: TEXTURE_MAX_RESOLUTION, integral: false },
          span,
          'Cylinder dimensions require exact unit values.',
        ),
      geometryProp(node.properties, 'radius_top') !== undefined,
      () => fail(span, 'Cylinder requires at least one positive end radius.'),
    );
    if (!dims) return null;
    const size = cylinderChartBox(dims[0], dims[1], dims[2]);
    return size.some((v) => v > TEXTURE_MAX_RESOLUTION)
      ? fail(span, `Cylinder chart box exceeds ${TEXTURE_MAX_RESOLUTION} units.`)
      : makeUsage({ kind: 'box', size }, span);
  }
  const size = node.properties.find((p) => p.name === 'size')!;
  const values = (size.value as Extract<AssetValue, { readonly kind: 'vector' }>).values;
  if (!positiveIntegral(values.map((v) => v.value)))
    return fail(size.span, geometrySizeMessage(node.kind), 'asset.geometry-size');
  const numbers = values.map((v) =>
    readUnit(v, TEXTURE_SIZE_BOUNDARY, size.span, 'Geometry dimensions require exact unit values.'),
  );
  if (numbers.some((n): n is null => n === null)) return null;
  return makeUsage(
    isBoxGeometryKind(node.kind)
      ? { kind: 'box', size: [numbers[0]!, numbers[1]!, numbers[2]!] }
      : { kind: 'flat', size: [numbers[0]!, numbers[1]!] },
    size.span,
  );
};

const walkGeometryUsages = (
  nodes: readonly InstantiatedGeometryNode[],
  usages: CollectedUsage[],
  diagnostics: readonly AssetDiagnostic[],
  issue: AssetIssue,
): boolean => {
  for (const node of nodes) {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) return false;
    if (isSurfaceGeometryKind(node.kind)) {
      const usage = collectSurfaceNodeUsage(node, issue);
      if (usage !== null) usages.push(usage);
    }
    if (node.children.length > 0 && !walkGeometryUsages(node.children, usages, diagnostics, issue))
      return false;
  }
  return true;
};

export const collectGeometryUsages = (
  instances: InstantiatedAssetIr['instances'],
  diagnostics: readonly AssetDiagnostic[],
  issue: AssetIssue,
): CollectedUsage[] => {
  const usages: CollectedUsage[] = [];
  for (const instance of [...instances].sort((a, b) => compareText(a.id, b.id))) {
    if (!walkGeometryUsages(instance.geometry, usages, diagnostics, issue)) break;
  }
  return usages;
};

const buildNodeObb = (
  node: InstantiatedGeometryNode,
  offset: Vec3,
  ancestors: readonly TransformLink[],
): SceneObb | null => {
  const v3 = (k: string, fb?: Vec3) => vec3Prop(node.properties, k, fb);
  const sc = (k: string, fb: number) => scalarProp(node.properties, k, fb);
  let origin: Vec3;
  let pivot: Vec3;
  let position: Vec3;
  let localCenter: Vec3;
  let half: Vec3;
  let basis: readonly [Vec3, Vec3, Vec3] = UNIT_BASIS;
  let planeBasis: PlaneBasisSpec | undefined;
  let cylinder: SceneObb['cylinder'];
  if (isBoxGeometryKind(node.kind) || node.kind === 'cylinder') {
    const at = add3(v3('at'), offset);
    let size: Vec3;
    let inflate = 0;
    if (node.kind === 'cylinder') {
      const radius = sc('radius', 1);
      const radiusTop = sc('radius_top', radius);
      const height = sc('height', 1);
      const axis = node.axis ?? 'y';
      const [from, to] = cylinderLocalBounds(at, radius, radiusTop, height, axis);
      origin = from;
      size = sub3(to, from);
      cylinder = { origin: at, radius, radiusTop, height, sides: sc('sides', 8), axis };
    } else {
      origin = at;
      size = v3('size', [1, 1, 1]);
      inflate = sc('inflate', 0);
    }
    pivot = add3(v3('pivot'), offset);
    position = v3('offset');
    localCenter = sub3(
      [origin[0] + size[0] / 2, origin[1] + size[1] / 2, origin[2] + size[2] / 2],
      pivot,
    );
    half = [size[0] / 2 + inflate, size[1] / 2 + inflate, size[2] / 2 + inflate];
  } else if (node.kind === 'plane') {
    const size2 = vecProp(node.properties, 'size', 2);
    if (size2 === null) return null;
    origin = v3('at');
    pivot = v3('pivot');
    position = add3(origin, offset);
    const u = v3('u_axis', [1, 0, 0]);
    const v = v3('v_axis', [0, 1, 0]);
    const normal = cross3(u, v);
    half = [size2[0]! / 2, size2[1]! / 2, 0.02];
    localCenter = add3(
      add3(scale3(u, half[0] - pivot[0]), scale3(v, half[1] - pivot[1])),
      scale3(normal, -pivot[2]),
    );
    basis = [u, v, normal];
    planeBasis = { u, v, normal };
  } else return null;
  const chain: readonly TransformLink[] = [
    { origin: add3(pivot, position), rotation: v3('rotate') },
    ...ancestors,
  ];
  const center = transformPointByChain(localCenter, chain);
  const ax = rotateDirByChain(basis[0], chain);
  const ay = rotateDirByChain(basis[1], chain);
  const az = rotateDirByChain(basis[2], chain);
  return {
    id: node.id,
    chartKey: node.surface ? `${node.surface.surface.key}\u0000${node.surface.chart}` : null,
    origin,
    pivot,
    chain,
    ...(planeBasis ? { planeBasis } : {}),
    ...(cylinder ? { cylinder } : {}),
    center,
    half,
    ax,
    ay,
    az,
    ...worldAabbFromBasis(center, ax, ay, az, half),
  };
};

const collectObbs = (
  nodes: readonly InstantiatedGeometryNode[],
  offset: Vec3,
  ancestors: readonly TransformLink[],
  out: SceneObb[],
): void => {
  for (const node of nodes) {
    const vis = geometryProp(node.properties, 'visible');
    if (vis?.kind === 'boolean' && !vis.value) continue;
    if (node.kind === 'bone') {
      const pivot = add3(vec3Prop(node.properties, 'pivot'), offset);
      collectObbs(
        node.children,
        offset,
        [
          {
            origin: add3(pivot, vec3Prop(node.properties, 'at')),
            rotation: vec3Prop(node.properties, 'rotate'),
          },
          ...ancestors,
        ],
        out,
      );
      continue;
    }
    const obb = buildNodeObb(node, offset, ancestors);
    if (obb !== null) out.push(obb);
    if (node.children.length > 0) collectObbs(node.children, offset, ancestors, out);
  }
};

const localPointAt = (obb: SceneObb, region: TextureRegion, x: number, y: number): Vec3 => {
  if (obb.planeBasis !== undefined) {
    const { u, v, normal } = obb.planeBasis;
    const s = region.density ?? 1;
    const du = (x + 0.5) / s - obb.pivot[0];
    const dv = (region.height - 0.5 - y) / s - obb.pivot[1];
    return [
      u[0] * du + v[0] * dv - normal[0] * obb.pivot[2],
      u[1] * du + v[1] * dv - normal[1] * obb.pivot[2],
      u[2] * du + v[2] * dv - normal[2] * obb.pivot[2],
    ];
  }
  if (obb.cylinder !== undefined)
    return sub3(
      cylinderTexelToLocal(
        obb.cylinder,
        region.direction ?? 'north',
        (x + 0.5) / region.width,
        (y + 0.5) / region.height,
      ).point,
      obb.pivot,
    );
  return sub3(add3(obb.origin, boxSurfacePoint(region, x, y)), obb.pivot);
};

export const buildTextureSceneContext = (ir: InstantiatedAssetIr): TextureSceneContext => {
  const obbs: SceneObb[] = [];
  for (const instance of ir.instances) {
    const o = instance.placement.origin;
    const offset: Vec3 =
      instance.placementAuthority === 'socket'
        ? [fractionToFloat(o[0]), fractionToFloat(o[1]), fractionToFloat(o[2])]
        : ZERO3;
    collectObbs(instance.geometry, offset, [], obbs);
  }
  const min: [number, number, number] =
    obbs.length === 0 ? [0, 0, 0] : [Infinity, Infinity, Infinity];
  const max: [number, number, number] =
    obbs.length === 0 ? [1, 1, 1] : [-Infinity, -Infinity, -Infinity];
  const byChart = groupBy(
    obbs.filter((obb): obb is SceneObb & { readonly chartKey: string } => obb.chartKey !== null),
    (obb) => obb.chartKey,
  );
  for (const obb of obbs) {
    for (let i = 0; i < 3; i += 1) {
      min[i] = Math.min(min[i]!, obb.aabbMin[i]!);
      max[i] = Math.max(max[i]!, obb.aabbMax[i]!);
    }
  }
  return {
    obbs,
    byChart,
    boundsMin: min,
    boundsMax: max,
    worldPointFor: (chartKey, region, x, y) => {
      const obb = byChart.get(chartKey)?.[0];
      return obb === undefined
        ? boxSurfacePoint(region, x, y)
        : transformPointByChain(localPointAt(obb, region, x, y), obb.chain);
    },
  };
};

const collectAoNeighbors = (
  owner: SceneObb | undefined,
  scene: TextureSceneContext | undefined,
  radius: number,
  probeOffset: number,
  hasBack: boolean,
  regions: readonly TextureRegion[],
): readonly SceneObb[] | null => {
  const setup = sampleBudget(regions, SURFACE_COST);
  if (setup === null) return null;
  if (setup === 0 || owner === undefined || scene === undefined) return [];
  const maxNeighbors = Math.floor(
    (MAX_TEXTURE_WORK - setup) / ((setup / SURFACE_COST) * (hasBack ? 2 : 1)),
  );
  const pad = radius + probeOffset;
  const nearby: SceneObb[] = [];
  for (const other of scene.obbs) {
    let skip = other.id === owner.id;
    for (let i = 0; !skip && i < 3; i += 1)
      skip =
        other.aabbMax[i]! < owner.aabbMin[i]! - pad || other.aabbMin[i]! > owner.aabbMax[i]! + pad;
    if (skip) continue;
    if (nearby.length === maxNeighbors) return null;
    nearby.push(other);
  }
  return nearby;
};

const nearestObbDistance = (
  [px, py, pz]: Vec3,
  [nx, ny, nz]: Vec3,
  hasBack: boolean,
  nearby: readonly SceneObb[],
  radius: number,
): number => {
  let nearest = Infinity;
  for (const other of nearby) {
    const front = distanceToObb(px + nx, py + ny, pz + nz, other, radius);
    const dist = hasBack
      ? Math.min(front, distanceToObb(px - nx, py - ny, pz - nz, other, radius))
      : front;
    if (dist < nearest) nearest = dist;
    if (nearest === 0) break;
  }
  return nearest;
};

const sampleRegionAo = (
  regions: readonly TextureRegion[],
  stride: number,
  owner: SceneObb,
  probeOffset: number,
  hasBack: boolean,
  nearby: readonly SceneObb[],
  radius: number,
  write: (idx: number, nearest: number) => void,
): void => {
  const isCyl = owner.planeBasis === undefined && owner.cylinder !== undefined;
  for (const r of regions) {
    const dir = r.direction ?? 'north';
    const fn = isCyl
      ? ZERO3
      : scale3(
          rotateDirByChain(
            owner.planeBasis ? owner.planeBasis.normal : CUBE_FACE_FRAMES[dir].normal,
            owner.chain,
          ),
          probeOffset,
        );
    forEachRect(r.x, r.y, r.width, r.height, stride, (x, y, idx) => {
      let local: Vec3;
      let normal = fn;
      if (isCyl) {
        const s = cylinderTexelToLocal(
          owner.cylinder!,
          dir,
          (x + 0.5) / r.width,
          (y + 0.5) / r.height,
        );
        local = sub3(s.point, owner.pivot);
        normal = scale3(rotateDirByChain(s.normal, owner.chain), probeOffset);
      } else local = localPointAt(owner, r, x, y);
      write(
        idx,
        nearestObbDistance(
          transformPointByChain(local, owner.chain),
          normal,
          hasBack,
          nearby,
          radius,
        ),
      );
    });
  }
};

const readAoRadius = (
  entries: PatternApplyCtx['entries'],
  context: PatternApplyCtx['context'],
): number | null => {
  const radProp = entries.get('radius');
  if (radProp === undefined) return 1.5;
  const val = context.evaluate(radProp.value);
  const num = val?.kind === 'number' ? fractionToFloat(val.value) : NaN;
  const err =
    val?.kind !== 'number' || (val.value.unit !== 'unit' && val.value.unit !== 'texel')
      ? 'AO radius requires a unit or texel scalar.'
      : !Number.isFinite(num) || num <= 0 || num > 16
        ? 'AO radius must be positive and at most 16.'
        : undefined;
  return err ? context.report.fail(radProp.value.span, 'asset.texture.invalid-pattern', err) : num;
};

export const applyAoPattern = (p: PatternApplyCtx): boolean => {
  const { statement, entries, chartKey, regions, context, grid, scene } = p;
  const { report } = context;
  const strength = readBoundedRatio(entries.get('strength'), 0.8, 'AO strength', context);
  const radius = readAoRadius(entries, context);
  if (strength === null || radius === null) return false;
  const owner = scene?.byChart.get(chartKey)?.[0];
  const hasBack = owner?.planeBasis !== undefined;
  const nearby = collectAoNeighbors(owner, scene, radius, CONTACT_PROBE_OFFSET, hasBack, regions);
  if (nearby === null)
    return report.reject(
      statement.span,
      'asset.texture-budget',
      'Contact AO exceeds the bounded work budget.',
    );
  if (owner === undefined || nearby.length === 0) return true;
  sampleRegionAo(
    regions,
    grid.width,
    owner,
    CONTACT_PROBE_OFFSET,
    hasBack,
    nearby,
    radius,
    (idx, d) => {
      if (d >= radius) return;
      const factor = strength * (1 - d / radius);
      const step = factor >= 0.55 ? 2 : factor >= 0.2 ? 1 : 0;
      if (step > grid.ao[idx]!) grid.ao[idx] = step;
    },
  );
  return true;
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
  const nearby = collectAoNeighbors(
    owner,
    scene,
    BENT_AO_RADIUS,
    BENT_PROBE_OFFSET,
    false,
    regions,
  );
  if (nearby === null || nearby.length === 0) return undefined;
  const out = new Float32Array(width * height);
  sampleRegionAo(
    regions,
    width,
    owner,
    BENT_PROBE_OFFSET,
    false,
    nearby,
    BENT_AO_RADIUS,
    (idx, d) => {
      out[idx] = d >= BENT_AO_RADIUS ? 0 : 1 - d / BENT_AO_RADIUS;
    },
  );
  return out;
};
