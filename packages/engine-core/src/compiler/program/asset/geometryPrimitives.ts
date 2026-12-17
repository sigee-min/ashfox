import { choices, compareText, type DiagnosticDetails } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { INFLATED_BOX_MESSAGE, isInflatedBoxValid } from '../../../model/boxExtent';
import { cylinderChartBox } from '../../../model/cylinderLayout';
import {
  buildExpressionVariantPlanes,
  type ExpressionVariantInput,
} from '../../../model/expression';
import type { UvRect, Vec2, Vec3 } from '../../../model/identity';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  cubeUnrotatedBounds,
  mapCubeFaces,
  type CubeFace,
  type CubeFaceDirection,
  type CubeFaces,
  type CubeNode,
  type SceneNode,
  type TaperNode,
  type Transform,
  type WedgeNode,
} from '../../../model/scene';
import { canonicalRotatePoint } from '../../../model/transform';
import { geometryKinds } from '../../../project/program/asset/geometryKinds';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import {
  identityTypedFrame,
  lowerAssetFrameToBoneTransform,
  type AssetExactFrame,
  type AssetExactUnitVector,
} from './frame';
import { type InstantiatedAssetIr, type InstantiatedGeometryNode } from './ir';
import type { AssetTextureChartPlan, AssetTexturePlan } from './texture/contract';
import {
  addExactNumber,
  assetVectorDescriptor,
  AssetValueNumericLimitError,
  isAssetNumberValueShape,
  NUMBER_BOUNDARY,
  type AssetExactNumber,
  type AssetValue,
  type AssetVectorValue,
} from './value';
import { toAssetCanonicalNumber } from './valueEval';

// ── Shared geometry helpers & boundaries ─────────────────────────────────────────────────────

export type CanonicalGeometryIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

export interface Context {
  readonly issue: CanonicalGeometryIssue;
  failed: boolean;
}

export interface ParentSolidBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

export type SurfaceBindings = ReadonlyMap<string, InstantiatedAssetIr['surfaces']>;
interface PropertyEntry {
  readonly value: AssetValue;
  readonly span: SourceSpan;
}
type CubeUvs = Readonly<Record<CubeFaceDirection, UvRect>>;
type Boundary = Readonly<{
  minimum: number;
  maximum: number;
  integral: boolean;
}>;
interface SurfacePlan {
  readonly plan: AssetTexturePlan;
  readonly chart: AssetTextureChartPlan;
  readonly material: 'opaque' | 'cutout' | 'double';
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const INTEGER_BOUNDARY: Boundary = Object.freeze({
  minimum: -MAX_SAFE,
  maximum: MAX_SAFE,
  integral: true,
});
const RATIO_BOUND: Boundary = Object.freeze({
  minimum: 0,
  maximum: 1000,
  integral: false,
});
const POS_BOUND: Boundary = Object.freeze({
  minimum: 1e-4,
  maximum: MAX_SAFE,
  integral: false,
});
const NON_NEG_BOUND: Boundary = Object.freeze({
  minimum: 0,
  maximum: MAX_SAFE,
  integral: false,
});
const ZERO_VEC3: Vec3 = freeze([0, 0, 0]);
const ONE_VEC3: Vec3 = freeze([1, 1, 1]);
export const ZERO_EXACT: AssetExactUnitVector = identityTypedFrame().origin;

export const report = (
  ctx: Context,
  path: string,
  span: SourceSpan,
  code: string,
  msg: string,
  hint?: string,
  details?: DiagnosticDetails,
): void => {
  ctx.failed = true;
  ctx.issue(path, span, code, msg, hint, details);
};

const fail = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  code: string,
  msg: string,
  span = node.span,
): void => report(ctx, node.sourcePath, span, code, msg);

export const addExactVec = (
  a: AssetExactUnitVector,
  b: AssetExactUnitVector,
): AssetExactUnitVector => [
  addExactNumber(a[0], b[0]),
  addExactNumber(a[1], b[1]),
  addExactNumber(a[2], b[2]),
];

export const positiveIntegral = (entries: readonly AssetExactNumber[]): boolean =>
  entries.every((e) => e.denominator === 1n && e.numerator > 0n && e.unit !== 'plain');

export const geometrySizeMessage = (kind: string): string =>
  `${kind.charAt(0).toUpperCase()}${kind.slice(1)} size must contain positive integral unit components.`;

const propertyMap = (
  node: InstantiatedGeometryNode,
  ctx: Context,
): ReadonlyMap<string, PropertyEntry> => {
  const result = new Map<string, PropertyEntry>();
  if (!Object.hasOwn(geometryKinds, node.kind)) {
    fail(ctx, node, 'asset.invalid-geometry-scope', `Unknown geometry kind "${node.kind}".`);
    return result;
  }
  const { fields, required } = geometryKinds[node.kind];
  for (const prop of node.properties) {
    if (!Object.hasOwn(fields, prop.name)) {
      report(
        ctx,
        node.sourcePath,
        prop.span,
        'asset.invalid-geometry-property',
        `Property "${prop.name}" is not allowed on a ${node.kind}.`,
        docsHint('model'),
        choices(prop.name, Object.keys(fields)),
      );
    } else if (result.has(prop.name)) {
      fail(
        ctx,
        node,
        'asset.duplicate-geometry-property',
        `Geometry property "${prop.name}" is declared more than once.`,
        prop.span,
      );
    } else {
      result.set(prop.name, { value: prop.value, span: prop.span });
    }
  }
  for (const name of required) {
    if (!result.has(name)) {
      fail(
        ctx,
        node,
        'asset.missing-geometry-property',
        `A ${node.kind} requires an explicit "${name}" property.`,
      );
    }
  }
  return result;
};

export const exactVector = (
  entry: PropertyEntry | undefined,
  type: AssetVectorValue['type'],
  ctx: Context,
  path: string,
  ownerSpan: SourceSpan,
): readonly AssetExactNumber[] | null => {
  const { arity: len, component: unit } = assetVectorDescriptor(type)!;
  const val = entry?.value;
  if (
    !entry ||
    val?.kind !== 'vector' ||
    val.type !== type ||
    !Array.isArray(val.values) ||
    val.values.length !== len ||
    !val.values.every(isAssetNumberValueShape)
  ) {
    report(
      ctx,
      path,
      entry?.span ?? ownerSpan,
      'asset.geometry-value',
      `Geometry value must be an exact ${type} vector.`,
    );
    return null;
  }
  if (val.values.some((v) => v.value.unit !== unit || v.type !== unit)) {
    report(
      ctx,
      path,
      entry.span,
      'asset.geometry-value',
      `Geometry vector components must use ${unit}.`,
    );
    return null;
  }
  return val.values.map((v) => v.value);
};

const readVec = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  entry: PropertyEntry | undefined,
  type: AssetVectorValue['type'],
) => exactVector(entry, type, ctx, node.sourcePath, node.span);

const toCanonical = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  value: AssetExactNumber,
  boundary: Boundary,
  span: SourceSpan,
): number | null => {
  const res = toAssetCanonicalNumber(value, boundary, span);
  if (!res.ok) {
    for (const d of res.diagnostics) fail(ctx, node, d.code, d.message, d.span);
    return null;
  }
  return res.value === 0 ? 0 : res.value;
};

const readNum = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  entry: PropertyEntry | undefined,
  unit: AssetExactNumber['unit'],
  boundary: Boundary,
  span = entry?.span ?? node.span,
): number | null => {
  if (
    !entry ||
    entry.value.kind !== 'number' ||
    !isAssetNumberValueShape(entry.value) ||
    entry.value.value.unit !== unit ||
    entry.value.type !== (unit === 'plain' ? 'integer' : unit)
  ) {
    fail(
      ctx,
      node,
      'asset.geometry-value',
      `Geometry value must be an exact ${unit} number.`,
      entry?.span ?? node.span,
    );
    return null;
  }
  return toCanonical(ctx, node, entry.value.value, boundary, span);
};

const toVec3 = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  entries: readonly AssetExactNumber[],
  boundary = NUMBER_BOUNDARY,
  span = node.span,
): Vec3 | null => {
  if (entries.length !== 3) return null;
  const x = toCanonical(ctx, node, entries[0]!, boundary, span);
  const y = toCanonical(ctx, node, entries[1]!, boundary, span);
  const z = toCanonical(ctx, node, entries[2]!, boundary, span);
  return x === null || y === null || z === null ? null : freeze([x, y, z]);
};

const toVec2 = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  entries: readonly AssetExactNumber[],
  boundary = INTEGER_BOUNDARY,
  span = node.span,
): Vec2 | null => {
  if (entries.length !== 2) return null;
  const x = toCanonical(ctx, node, entries[0]!, boundary, span);
  const y = toCanonical(ctx, node, entries[1]!, boundary, span);
  return x === null || y === null ? null : freeze([x, y]);
};

const shiftVec3 = (
  vec: readonly AssetExactNumber[],
  offset: AssetExactUnitVector | null,
): readonly AssetExactNumber[] =>
  offset === null
    ? vec
    : [
        addExactNumber(vec[0]!, offset[0]),
        addExactNumber(vec[1]!, offset[1]),
        addExactNumber(vec[2]!, offset[2]),
      ];

const readBool = (
  ctx: Context,
  node: InstantiatedGeometryNode,
  entry: PropertyEntry | undefined,
  fallback: boolean,
): boolean | null => {
  if (entry === undefined) return fallback;
  if (
    entry.value.kind !== 'boolean' ||
    entry.value.type !== 'bool' ||
    typeof entry.value.value !== 'boolean'
  ) {
    fail(ctx, node, 'asset.geometry-value', 'Geometry value must be boolean.', entry.span);
    return null;
  }
  return entry.value.value;
};

const visibleFor = (
  props: ReadonlyMap<string, PropertyEntry>,
  ctx: Context,
  node: InstantiatedGeometryNode,
): boolean => readBool(ctx, node, props.get('visible'), true) ?? false;

const readOptVec3 = (
  props: ReadonlyMap<string, PropertyEntry>,
  name: string,
  type: AssetVectorValue['type'],
  offset: AssetExactUnitVector | null,
  ctx: Context,
  node: InstantiatedGeometryNode,
  fallback: Vec3 = ZERO_VEC3,
): Vec3 | null => {
  const entry = props.get(name);
  if (!entry) return offset ? toVec3(ctx, node, offset) : fallback;
  const ex = readVec(ctx, node, entry, type);
  return ex ? toVec3(ctx, node, shiftVec3(ex, offset), NUMBER_BOUNDARY, entry.span) : null;
};

const transformFor = (
  props: ReadonlyMap<string, PropertyEntry>,
  ctx: Context,
  node: InstantiatedGeometryNode,
  allowPivot: boolean,
  posKey: 'at' | 'offset' = 'offset',
  posOffset: AssetExactUnitVector | null = null,
  pivotOffset: AssetExactUnitVector | null = null,
): Transform | null => {
  const pos = readOptVec3(
    props,
    posKey,
    'vec3<unit>',
    props.has(posKey) ? posOffset : null,
    ctx,
    node,
  );
  const rot = readOptVec3(props, 'rotate', 'vec3<degree>', null, ctx, node);
  const piv = allowPivot
    ? readOptVec3(props, 'pivot', 'vec3<unit>', pivotOffset, ctx, node)
    : ZERO_VEC3;
  return pos && rot && piv ? { position: pos, rotation: rot, scale: ONE_VEC3, pivot: piv } : null;
};

// ── Primitive lowering ───────────────────────────────────────────────────────────────────────

const cubeUv = (
  origin: readonly [number, number],
  [x, y, z]: readonly [number, number, number],
): CubeUvs => {
  const [ox, oy] = origin;
  const rect = (l: number, t: number, w: number, h: number): UvRect =>
    freeze([ox + l, oy + t, ox + l + w, oy + t + h]);
  return freeze({
    west: rect(0, z, z, y),
    north: rect(z, z, x, y),
    east: rect(z + x, z, z, y),
    south: rect(z + x + z, z, x, y),
    up: rect(z, 0, x, z),
    down: rect(z + x, 0, x, z),
  });
};

const mirroredCubeUvs = (uv: CubeUvs): CubeUvs =>
  mapCubeFaces((dir) => {
    const r = uv[dir === 'east' || dir === 'west' ? CUBE_FACE_FRAMES[dir].opposite : dir];
    return freeze([r[2], r[1], r[0], r[3]]);
  });

const validChartBounds = (plan: AssetTexturePlan, c: AssetTextureChartPlan): boolean =>
  Number.isSafeInteger(plan.texture.width) &&
  Number.isSafeInteger(plan.texture.height) &&
  plan.texture.width > 0 &&
  plan.texture.height > 0 &&
  Number.isSafeInteger(c.origin[0]) &&
  Number.isSafeInteger(c.origin[1]) &&
  c.origin[0] >= 0 &&
  c.origin[1] >= 0 &&
  Number.isSafeInteger(c.width) &&
  Number.isSafeInteger(c.height) &&
  c.width > 0 &&
  c.height > 0 &&
  c.origin[0] + c.width <= plan.texture.width &&
  c.origin[1] + c.height <= plan.texture.height &&
  typeof plan.texture.id === 'string' &&
  plan.texture.id.length > 0;

const surfacePlan = (
  node: InstantiatedGeometryNode,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  ctx: Context,
  layout: 'box' | 'flat',
): SurfacePlan | null => {
  const s = node.surface;
  if (!s) {
    fail(
      ctx,
      node,
      'asset.geometry-surface',
      `${node.kind} requires one concrete surface chart binding.`,
    );
    return null;
  }
  const bindings = surfaces.get(s.surface.key) ?? [];
  const binding = bindings[0];
  const plan = plans.get(s.surface.key);
  const chart = plan?.charts[s.chart];
  if (
    bindings.length !== 1 ||
    !binding ||
    !plan ||
    !chart ||
    plan.surfaceSymbol.key !== s.surface.key
  ) {
    const msg =
      bindings.length > 1
        ? `Surface "${s.surface.key}" is bound more than once.`
        : `Surface "${s.surface.key}" and chart "${s.chart}" must be materialized.`;
    fail(ctx, node, 'asset.geometry-surface', msg, s.span);
    return null;
  }
  if (chart.layout !== layout) {
    fail(
      ctx,
      node,
      'asset.geometry-surface',
      `Chart "${s.chart}" has layout ${chart.layout}, expected ${layout}.`,
      s.span,
    );
    return null;
  }
  if (!validChartBounds(plan, chart)) {
    fail(
      ctx,
      node,
      'asset.geometry-surface',
      `Chart "${s.chart}" is outside its concrete texture atlas.`,
      s.span,
    );
    return null;
  }
  return freeze({ plan, chart, material: binding.material });
};

const readBoxGeometry = (
  node: InstantiatedGeometryNode,
  offset: AssetExactUnitVector | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  ctx: Context,
) => {
  const properties = propertyMap(node, ctx);
  const originEntry = properties.get('at');
  const sizeEntry = properties.get('size');
  const rawOrigin = readVec(ctx, node, originEntry, 'vec3<unit>');
  const sizeExact = readVec(ctx, node, sizeEntry, 'vec3<unit>');
  if (!sizeEntry || !sizeExact) return null;
  if (!positiveIntegral(sizeExact)) {
    fail(ctx, node, 'asset.geometry-size', geometrySizeMessage(node.kind), sizeEntry.span);
    return null;
  }
  if (!originEntry || !rawOrigin) return null;
  const origin = shiftVec3(rawOrigin, offset);
  let endpoint: readonly AssetExactNumber[];
  try {
    endpoint = origin.map((v, i) => addExactNumber(v, sizeExact[i]!));
  } catch (err) {
    if (!(err instanceof AssetValueNumericLimitError)) throw err;
    const label = `${node.kind.charAt(0).toUpperCase()}${node.kind.slice(1)}`;
    fail(
      ctx,
      node,
      'asset.geometry-size',
      `${label} bounds exceed the exact arithmetic budget.`,
      sizeEntry.span,
    );
    return null;
  }
  const from = toVec3(ctx, node, origin, NUMBER_BOUNDARY, originEntry.span);
  const to = toVec3(ctx, node, endpoint, NUMBER_BOUNDARY, sizeEntry.span);
  const size = toVec3(ctx, node, sizeExact, INTEGER_BOUNDARY, sizeEntry.span);
  if (!from || !to || !size) return null;
  const transform = transformFor(properties, ctx, node, true, 'offset', null, offset);
  const infEntry = properties.get('inflate');
  const inflate = infEntry
    ? readNum(ctx, node, infEntry, 'unit', NUMBER_BOUNDARY, infEntry.span)
    : 0;
  if (inflate !== null && !isInflatedBoxValid(size, inflate)) {
    fail(ctx, node, 'asset.geometry-inflate', INFLATED_BOX_MESSAGE, infEntry!.span);
    return null;
  }
  const mirror = readBool(ctx, node, properties.get('mirror'), false);
  const surface = surfacePlan(node, surfaces, plans, ctx, 'box');
  if (!transform || inflate === null || mirror === null || !surface) return null;
  const d = surface.chart.density;
  const baseUv = cubeUv(surface.chart.origin, [size[0] * d, size[1] * d, size[2] * d]);
  return {
    properties,
    from,
    to,
    sizeExact,
    transform,
    inflate,
    mirror,
    surface,
    baseUv,
  };
};

const lowerCubeFace = (
  dir: CubeFaceDirection,
  faceByDir: ReadonlyMap<string, InstantiatedGeometryNode>,
  surface: SurfacePlan,
  uv: CubeUvs,
  flip: boolean,
  ctx: Context,
): CubeFace => {
  const child = faceByDir.get(dir);
  if (!child)
    return freeze({
      enabled: true,
      textureId: surface.plan.texture.id,
      uv: uv[dir],
      rotation: 0,
    });
  const props = propertyMap(child, ctx);
  if (child.surface !== null) {
    fail(
      ctx,
      child,
      'asset.geometry-surface',
      'Face nodes cannot own surface bindings.',
      child.surface.span,
    );
  }
  const enabled = readBool(ctx, child, props.get('enabled'), true) ?? false;
  let rawRot: 0 | 90 | 180 | 270 = 0;
  const rotEntry = props.get('rotate');
  if (rotEntry !== undefined) {
    const val = readNum(ctx, child, rotEntry, 'plain', INTEGER_BOUNDARY, rotEntry.span);
    if (val === 0 || val === 90 || val === 180 || val === 270) rawRot = val;
    else if (val !== null) {
      fail(
        ctx,
        child,
        'asset.geometry-face',
        'Face rotation must be exactly 0, 90, 180, or 270 degrees.',
        rotEntry.span,
      );
    }
  }
  const rotation = flip ? (rawRot === 90 ? 270 : rawRot === 270 ? 90 : rawRot) : rawRot;
  return freeze({
    enabled,
    textureId: surface.plan.texture.id,
    uv: uv[dir],
    rotation,
  });
};

const collectCubeFaces = (
  node: InstantiatedGeometryNode,
  ctx: Context,
): ReadonlyMap<string, InstantiatedGeometryNode> => {
  const map = new Map<string, InstantiatedGeometryNode>();
  for (const child of node.children) {
    if (child.kind !== 'face') continue;
    const dir = child.id.slice(child.id.lastIndexOf('/') + 1);
    if (!CUBE_FACE_DIRECTIONS.some((c) => c === dir)) {
      fail(
        ctx,
        child,
        'asset.geometry-face',
        'Cube faces must use one of the six canonical directions.',
      );
    } else if (map.has(dir)) {
      fail(
        ctx,
        child,
        'asset.duplicate-geometry-face',
        `Cube face "${dir}" is declared more than once.`,
      );
    } else map.set(dir, child);
  }
  return map;
};

const solidFaces = (surface: SurfacePlan, uv: CubeUvs): CubeFaces =>
  mapCubeFaces((dir) =>
    freeze({
      enabled: true,
      textureId: surface.plan.texture.id,
      uv: uv[dir],
      rotation: 0,
    }),
  );

const lowerCube = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  ctx: Context,
): SceneNode | null => {
  const base = readBoxGeometry(node, offset, surfaces, plans, ctx);
  if (!base) return null;
  const d = BigInt(base.surface.chart.density);
  const expW = (2n * base.sizeExact[0]!.numerator + 2n * base.sizeExact[2]!.numerator) * d;
  const expH = (base.sizeExact[1]!.numerator + base.sizeExact[2]!.numerator) * d;
  if (
    expW > BigInt(MAX_SAFE) ||
    expH > BigInt(MAX_SAFE) ||
    BigInt(base.surface.chart.width) !== expW ||
    BigInt(base.surface.chart.height) !== expH
  ) {
    fail(
      ctx,
      node,
      'asset.geometry-surface',
      'Box chart dimensions must exactly match the cube box UV net.',
      node.surface!.span,
    );
  }
  const faceByDir = collectCubeFaces(node, ctx);
  const uvMirrorX = node.uvMirrorX === true;
  const flip = uvMirrorX !== base.mirror;
  const uv = flip ? mirroredCubeUvs(base.baseUv) : base.baseUv;
  const faces = mapCubeFaces((dir) => lowerCubeFace(dir, faceByDir, base.surface, uv, flip, ctx));
  const exactFaces = CUBE_FACE_DIRECTIONS.every(
    (dir) => faces[dir].enabled && (faces[dir].rotation ?? 0) === 0,
  );
  const useBoxUv = !uvMirrorX && !base.mirror && base.surface.chart.density === 1 && exactFaces;
  return {
    id: node.id,
    kind: 'cube',
    name: node.id,
    parentId,
    geometryMode: 'axis-box',
    bounds: { from: base.from, to: base.to },
    transform: base.transform,
    visible: visibleFor(base.properties, ctx, node),
    inflate: base.inflate,
    mirror: false,
    boxUv: useBoxUv,
    ...(useBoxUv
      ? {
          uvOffset: freeze([base.surface.chart.origin[0], base.surface.chart.origin[1]]),
        }
      : {}),
    faces,
  };
};

const lowerTaperOrWedge = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  ctx: Context,
): SceneNode | null => {
  const base = readBoxGeometry(node, offset, surfaces, plans, ctx);
  if (!base) return null;
  const uv = (node.uvMirrorX === true) !== base.mirror ? mirroredCubeUvs(base.baseUv) : base.baseUv;
  const common = {
    id: node.id,
    name: node.id,
    parentId,
    bounds: { from: base.from, to: base.to },
    transform: base.transform,
    visible: visibleFor(base.properties, ctx, node),
    inflate: base.inflate,
    mirror: false as const,
    faces: solidFaces(base.surface, uv),
  };
  if (node.kind === 'wedge')
    return {
      ...common,
      kind: 'wedge',
      slope: node.slope ?? 'north',
    } as WedgeNode;
  const scaleEx = readVec(ctx, node, base.properties.get('top_scale'), 'vec2<ratio>');
  const topScale = scaleEx ? toVec2(ctx, node, scaleEx, RATIO_BOUND) : null;
  if (!topScale) return null;
  const axis = node.axis ?? 'y';
  return {
    ...common,
    kind: 'taper',
    topScale,
    axis,
    ...(axis === 'x' && node.uvMirrorX === true ? { reversed: true as const } : {}),
  } as TaperNode;
};

const lowerCylinder = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  ctx: Context,
): SceneNode | null => {
  const props = propertyMap(node, ctx);
  const origEx = readVec(ctx, node, props.get('at'), 'vec3<unit>');
  const origin = origEx ? toVec3(ctx, node, shiftVec3(origEx, offset)) : null;
  const radius = readNum(ctx, node, props.get('radius'), 'unit', NON_NEG_BOUND, node.span);
  const height = readNum(ctx, node, props.get('height'), 'unit', POS_BOUND, node.span);
  const topEntry = props.get('radius_top');
  const radiusTop = topEntry
    ? readNum(ctx, node, topEntry, 'unit', NON_NEG_BOUND, node.span)
    : radius;
  const sidesEntry = props.get('sides');
  let sides: 6 | 8 | 12 | null = 8;
  if (sidesEntry) {
    const num = readNum(ctx, node, sidesEntry, 'plain', INTEGER_BOUNDARY, sidesEntry.span);
    if (num === 6 || num === 8 || num === 12) sides = num;
    else {
      if (num !== null)
        fail(
          ctx,
          node,
          'asset.geometry-value',
          'Cylinder sides must be 6, 8, or 12.',
          sidesEntry.span,
        );
      sides = null;
    }
  }
  if (radius !== null && radiusTop !== null && radius <= 0 && radiusTop <= 0) {
    fail(ctx, node, 'asset.geometry-value', 'Cylinder requires at least one positive end radius.');
    return null;
  }
  const transform = transformFor(props, ctx, node, true, 'offset', null, offset);
  const surface = surfacePlan(node, surfaces, plans, ctx, 'box');
  if (
    !origin ||
    radius === null ||
    height === null ||
    radiusTop === null ||
    sides === null ||
    !transform ||
    !surface
  ) {
    return null;
  }
  const d = surface.chart.density;
  const [bw, bh, bd] = cylinderChartBox(radius, radiusTop, height);
  return {
    id: node.id,
    kind: 'cylinder',
    name: node.id,
    parentId,
    origin,
    radius,
    radiusTop,
    height,
    sides,
    axis: node.axis ?? 'y',
    transform,
    visible: visibleFor(props, ctx, node),
    faces: solidFaces(surface, cubeUv(surface.chart.origin, [bw * d, bh * d, bd * d])),
  };
};

const signedUnitAxis = (entries: readonly AssetExactNumber[]): Vec3 | null => {
  if (
    entries.length !== 3 ||
    entries.some(
      (e) => e.unit !== 'unit' || e.denominator !== 1n || ![-1n, 0n, 1n].includes(e.numerator),
    )
  ) {
    return null;
  }
  const vals = entries.map((e) => (e.numerator === -1n ? -1 : e.numerator === 0n ? 0 : 1));
  return vals.filter((v) => v !== 0).length === 1 ? freeze([vals[0]!, vals[1]!, vals[2]!]) : null;
};

const readPlaneBasis = (
  uEx: readonly AssetExactNumber[],
  vEx: readonly AssetExactNumber[],
  props: ReadonlyMap<string, PropertyEntry>,
  node: InstantiatedGeometryNode,
  ctx: Context,
) => {
  const uAxis = signedUnitAxis(uEx);
  const vAxis = signedUnitAxis(vEx);
  const dot =
    uAxis && vAxis ? uAxis[0] * vAxis[0] + uAxis[1] * vAxis[1] + uAxis[2] * vAxis[2] : null;
  if (!uAxis || !vAxis || dot !== 0) {
    fail(
      ctx,
      node,
      'asset.geometry-axis',
      'Plane axes must be distinct signed orthogonal unit axes.',
      props.get('u_axis')?.span ?? node.span,
    );
    return null;
  }
  const normal: Vec3 = freeze([
    uAxis[1] * vAxis[2] - uAxis[2] * vAxis[1],
    uAxis[2] * vAxis[0] - uAxis[0] * vAxis[2],
    uAxis[0] * vAxis[1] - uAxis[1] * vAxis[0],
  ]);
  return { normal, uAxis, vAxis };
};

const lowerPlane = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  ctx: Context,
): SceneNode | null => {
  const props = propertyMap(node, ctx);
  const rawOrigin = readVec(ctx, node, props.get('at'), 'vec3<unit>');
  const sizeEx = readVec(ctx, node, props.get('size'), 'vec2<unit>');
  const uEx = readVec(ctx, node, props.get('u_axis'), 'vec3<unit>');
  const vEx = readVec(ctx, node, props.get('v_axis'), 'vec3<unit>');
  if (sizeEx && !positiveIntegral(sizeEx)) {
    fail(
      ctx,
      node,
      'asset.geometry-size',
      geometrySizeMessage(node.kind),
      props.get('size')?.span ?? node.span,
    );
    return null;
  }
  if (!rawOrigin || !sizeEx || !uEx || !vEx) return null;
  const basis = readPlaneBasis(uEx, vEx, props, node, ctx);
  if (!basis) return null;
  const orig = toVec3(
    ctx,
    node,
    shiftVec3(rawOrigin, offset),
    NUMBER_BOUNDARY,
    props.get('at')?.span ?? node.span,
  );
  const size = toVec2(ctx, node, sizeEx, INTEGER_BOUNDARY, props.get('size')?.span ?? node.span);
  const transform = transformFor(props, ctx, node, true, 'at', offset, null);
  const surface = surfacePlan(node, surfaces, plans, ctx, 'flat');
  if (!orig || !size || !transform || !surface) return null;
  const d = surface.chart.density;
  if (surface.chart.width !== size[0] * d || surface.chart.height !== size[1] * d) {
    fail(
      ctx,
      node,
      'asset.geometry-surface',
      'Flat chart dimensions must exactly match the plane size.',
      node.surface!.span,
    );
  }
  const uv: UvRect = freeze([
    surface.chart.origin[0],
    surface.chart.origin[1],
    surface.chart.origin[0] + size[0] * d,
    surface.chart.origin[1] + size[1] * d,
  ]);
  const textureId = surface.plan.texture.id;
  const sidedness = surface.material === 'double' ? 'double' : 'front';
  return {
    id: node.id,
    kind: 'plane',
    name: node.id,
    parentId,
    size,
    transform,
    visible: visibleFor(props, ctx, node),
    sidedness,
    coverageId: `${textureId}\u0000${surface.chart.id}`,
    basis: freeze({
      ...basis,
      orientation: node.uvMirrorX === true ? 'mirror-u' : 'normal',
    }),
    faces: {
      front: freeze({ enabled: true, textureId, uv, rotation: 0 }),
      back: freeze({
        enabled: sidedness === 'double',
        textureId,
        uv,
        rotation: 0,
      }),
    },
  };
};

const lowerExpressionSlot = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  forward: 'north' | 'south' | 'east' | 'west',
  parentBounds: ParentSolidBounds | undefined,
  ctx: Context,
): readonly SceneNode[] => {
  const props = propertyMap(node, ctx);
  const sizeEx = readVec(ctx, node, props.get('size'), 'vec2<unit>');
  const size = sizeEx ? toVec2(ctx, node, sizeEx) : null;
  const origin = readOptVec3(props, 'at', 'vec3<unit>', props.has('at') ? offset : null, ctx, node);
  const uAxis = readOptVec3(props, 'u_axis', 'vec3<unit>', null, ctx, node, freeze([1, 0, 0]));
  const vAxis = readOptVec3(props, 'v_axis', 'vec3<unit>', null, ctx, node, freeze([0, 1, 0]));
  const transform = transformFor(props, ctx, node, true);
  if (!size || !origin || !uAxis || !vAxis || !transform) return [];
  const variantInputs: ExpressionVariantInput[] = [];
  for (const item of [...(node.expressionVariants ?? [])].sort((a, b) =>
    compareText(a.variant, b.variant),
  )) {
    const plan = plans.get(item.surface.surface.key);
    const binding = surfaces
      .get(item.surface.surface.key)
      ?.find((s) => s.contract.key !== '' || s.surface.key === item.surface.surface.key);
    const chart = plan?.charts[item.surface.chart];
    if (!plan || !binding || !chart || chart.layout !== 'flat') {
      fail(
        ctx,
        node,
        'asset.geometry-surface',
        `Expression variant "${item.variant}" requires a flat chart.`,
        item.span,
      );
      continue;
    }
    const d = chart.density;
    variantInputs.push({
      variant: item.variant,
      textureId: plan.texture.id,
      uv: freeze([
        chart.origin[0],
        chart.origin[1],
        chart.origin[0] + size[0] * d,
        chart.origin[1] + size[1] * d,
      ]),
      coverageId: `${plan.texture.id}\u0000${chart.id}`,
    });
  }
  return buildExpressionVariantPlanes(
    {
      slotId: node.id,
      parentId,
      origin,
      size,
      uAxis,
      vAxis,
      position: transform.position,
      rotation: transform.rotation,
      pivot: transform.pivot,
      visible: visibleFor(props, ctx, node),
      placement: node.placement ?? 'front',
      forward,
      parentBounds,
      hasOrigin: props.has('at'),
      hasUAxis: props.has('u_axis'),
    },
    variantInputs,
  );
};

const lowerBoneOrLocator = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  connFrame: AssetExactFrame | null,
  connSpan: SourceSpan | null,
  ctx: Context,
): SceneNode | null => {
  if (node.kind === 'bone' && connSpan !== null) {
    const transform = connFrame ? lowerAssetFrameToBoneTransform(connFrame) : null;
    if (transform)
      return {
        id: node.id,
        kind: 'bone',
        name: node.id,
        parentId,
        transform,
        visible: true,
      };
    fail(
      ctx,
      node,
      'asset.connection-frame',
      'Socket local placement has no canonical transform.',
      connSpan,
    );
    return null;
  }
  const props = propertyMap(node, ctx);
  if (node.kind === 'locator' && (node.surface !== null || node.children.length > 0)) {
    fail(
      ctx,
      node,
      'asset.invalid-geometry-scope',
      'Locator nodes cannot contain surfaces or geometry children.',
    );
  } else if (node.kind === 'bone' && node.surface !== null) {
    fail(ctx, node, 'asset.geometry-surface', 'Bone nodes cannot own surface chart bindings.');
  }
  const isBone = node.kind === 'bone';
  const transform = transformFor(props, ctx, node, isBone, 'at', null, isBone ? offset : null);
  return transform
    ? {
        id: node.id,
        kind: isBone ? 'bone' : 'locator',
        name: node.id,
        parentId,
        transform,
        visible: visibleFor(props, ctx, node),
      }
    : null;
};

export const solidNodeBounds = (node: CubeNode | TaperNode | WedgeNode): ParentSolidBounds => {
  const b = node.kind === 'cube' ? cubeUnrotatedBounds(node) : node.bounds;
  const inf = node.inflate;
  const f: Vec3 = [b.from[0] - inf, b.from[1] - inf, b.from[2] - inf];
  const t: Vec3 = [b.to[0] + inf, b.to[1] + inf, b.to[2] + inf];
  const { position, rotation, pivot } = node.transform;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i += 1) {
    const r = canonicalRotatePoint(
      [
        (i & 1 ? t[0] : f[0]) - pivot[0],
        (i & 2 ? t[1] : f[1]) - pivot[1],
        (i & 4 ? t[2] : f[2]) - pivot[2],
      ],
      rotation,
    );
    const px = r[0] + pivot[0] + position[0];
    const py = r[1] + pivot[1] + position[1];
    const pz = r[2] + pivot[2] + position[2];
    min[0] = Math.min(min[0], px);
    min[1] = Math.min(min[1], py);
    min[2] = Math.min(min[2], pz);
    max[0] = Math.max(max[0], px);
    max[1] = Math.max(max[1], py);
    max[2] = Math.max(max[2], pz);
  }
  return { min, max };
};

export const lowerGeometryNode = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  connFrame: AssetExactFrame | null,
  connSpan: SourceSpan | null,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  forward: 'north' | 'south' | 'east' | 'west',
  parentBounds: ParentSolidBounds | undefined,
  ctx: Context,
): readonly SceneNode[] => {
  if (node.kind === 'expression_slot') {
    return lowerExpressionSlot(node, parentId, offset, surfaces, plans, forward, parentBounds, ctx);
  }
  let one: SceneNode | null = null;
  if (node.kind === 'bone' || node.kind === 'locator') {
    one = lowerBoneOrLocator(node, parentId, offset, connFrame, connSpan, ctx);
  } else if (node.kind === 'cube') one = lowerCube(node, parentId, offset, surfaces, plans, ctx);
  else if (node.kind === 'plane') one = lowerPlane(node, parentId, offset, surfaces, plans, ctx);
  else if (node.kind === 'cylinder')
    one = lowerCylinder(node, parentId, offset, surfaces, plans, ctx);
  else if (node.kind === 'taper' || node.kind === 'wedge')
    one = lowerTaperOrWedge(node, parentId, offset, surfaces, plans, ctx);
  if (!one) return [];
  const contact = node.properties.find((p) => p.name === 'grip_contact')?.value;
  return contact?.kind === 'boolean' && contact.value
    ? [{ ...one, tags: [...(one.tags ?? []), 'grip_contact'] }]
    : [one];
};
