import { compareText } from '@ashfox/internal-contracts';
import { cross3, dot3 } from '../../../math/vec3';
import { isSignedAxisVector } from '../../../model';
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
import type { SourceSpan } from '../../../project/source/contract';
import {
  AssetValueNumericLimitError,
  INTEGER_BOUNDARY,
  MAX_SAFE,
  NUMBER_BOUNDARY,
  addExact,
  assetVectorDescriptor,
  readExactScalar,
  toAssetCanonicalNumber,
  type AssetExactNumber,
  type AssetValue,
  type AssetVectorValue,
  type CanonicalBoundary,
} from './value';
import {
  lowerAssetFrameToBoneTransform,
  type AssetExactFrame,
  type AssetExactUnitVector,
  type AssetIssue,
  type InstantiatedAssetIr,
  type InstantiatedGeometryNode,
} from './ir';
import type { AssetTextureChartPlan, AssetTexturePlan } from './textureRaster';

interface PropertyEntry {
  readonly value: AssetValue;
  readonly span: SourceSpan;
}
export interface GeometryContext {
  readonly props: Map<InstantiatedGeometryNode, ReadonlyMap<string, PropertyEntry>>;
  failed: boolean;
  report: AssetIssue;
  fail(node: InstantiatedGeometryNode, code: string, msg: string, span?: SourceSpan): null;
}
export interface ParentSolidBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}
export interface PrimitiveState {
  readonly forward: InstantiatedAssetIr['settings']['forward'];
  readonly surfaces: ReadonlyMap<string, InstantiatedAssetIr['surfaces']>;
  readonly planMap: ReadonlyMap<string, AssetTexturePlan>;
  readonly context: GeometryContext;
}

type CubeUvs = Readonly<Record<CubeFaceDirection, UvRect>>;
interface SurfacePlan {
  readonly plan: AssetTexturePlan;
  readonly chart: AssetTextureChartPlan;
  readonly material: 'opaque' | 'cutout' | 'double';
}

const RATIO_BOUND: CanonicalBoundary = { minimum: 0, maximum: 1000, integral: false };
const POS_BOUND: CanonicalBoundary = { minimum: 1e-4, maximum: MAX_SAFE, integral: false };
const NON_NEG_BOUND: CanonicalBoundary = { minimum: 0, maximum: MAX_SAFE, integral: false };
const ZERO_VEC3: Vec3 = [0, 0, 0];
const ONE_VEC3: Vec3 = [1, 1, 1];

const capKind = (kind: string): string => `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;

export const positiveIntegral = (entries: readonly AssetExactNumber[]): boolean =>
  entries.every((e) => e.denominator === 1n && e.numerator > 0n && e.unit !== 'plain');

export const geometrySizeMessage = (kind: string): string =>
  `${capKind(kind)} size must contain positive integral unit components.`;

const shiftVec3 = (
  vec: readonly AssetExactNumber[],
  offset: AssetExactUnitVector | null,
): readonly AssetExactNumber[] =>
  offset === null
    ? vec
    : [addExact(vec[0]!, offset[0]), addExact(vec[1]!, offset[1]), addExact(vec[2]!, offset[2])];

const readVec = (
  ctx: GeometryContext,
  node: InstantiatedGeometryNode,
  entry: PropertyEntry | undefined,
  type: AssetVectorValue['type'],
) => {
  const info = assetVectorDescriptor(type);
  const val = entry?.value;
  if (
    !info ||
    !entry ||
    val?.kind !== 'vector' ||
    val.type !== type ||
    !Array.isArray(val.values) ||
    val.values.length !== info.arity
  )
    return ctx.fail(
      node,
      'asset.geometry-value',
      `Geometry value must be an exact ${type} vector.`,
      entry?.span ?? node.span,
    );
  if (val.values.some((v) => v.value.unit !== info.component || v.type !== info.component))
    return ctx.fail(
      node,
      'asset.geometry-value',
      `Geometry vector components must use ${info.component}.`,
      entry.span,
    );
  return val.values.map((v) => v.value);
};

const toNums = (
  ctx: GeometryContext,
  node: InstantiatedGeometryNode,
  entries: readonly AssetExactNumber[],
  len: number,
  boundary: CanonicalBoundary,
  span = node.span,
) => {
  if (entries.length !== len) return null;
  const out: number[] = [];
  for (let i = 0; i < len; i += 1) {
    const res = toAssetCanonicalNumber(entries[i]!, boundary, span);
    if (!res.ok) {
      for (const d of res.diagnostics) ctx.fail(node, d.code, d.message, d.span);
      return null;
    }
    out.push(res.value === 0 ? 0 : res.value);
  }
  return out;
};

export const nodeReader = (ctx: GeometryContext, node: InstantiatedGeometryNode) => {
  let props = ctx.props.get(node);
  if (!props) {
    props = new Map(node.properties.map((p) => [p.name, { value: p.value, span: p.span }]));
    ctx.props.set(node, props);
  }
  const vec = (entry: PropertyEntry | undefined, type: AssetVectorValue['type']) =>
    readVec(ctx, node, entry, type);
  const vec3 = (entries: readonly AssetExactNumber[], b = NUMBER_BOUNDARY, span = node.span) => {
    const v = toNums(ctx, node, entries, 3, b, span);
    return v ? ([v[0]!, v[1]!, v[2]!] as Vec3) : null;
  };
  const vec2 = (entries: readonly AssetExactNumber[], b = INTEGER_BOUNDARY, span = node.span) => {
    const v = toNums(ctx, node, entries, 2, b, span);
    return v ? ([v[0]!, v[1]!] as Vec2) : null;
  };
  const bool = (key: string, fallback: boolean): boolean | null => {
    const entry = props.get(key);
    if (entry === undefined) return fallback;
    if (
      entry.value.kind !== 'boolean' ||
      entry.value.type !== 'bool' ||
      typeof entry.value.value !== 'boolean'
    )
      return ctx.fail(node, 'asset.geometry-value', 'Geometry value must be boolean.', entry.span);
    return entry.value.value;
  };
  const optVec3 = (
    name: string,
    type: AssetVectorValue['type'],
    offset: AssetExactUnitVector | null,
    fallback: Vec3 = ZERO_VEC3,
  ): Vec3 | null => {
    const entry = props.get(name);
    if (!entry) return offset ? vec3(offset) : fallback;
    const ex = vec(entry, type);
    return ex ? vec3(shiftVec3(ex, offset), NUMBER_BOUNDARY, entry.span) : null;
  };
  return {
    props,
    vec,
    vec2,
    vec3,
    bool,
    visible: () => bool('visible', true) ?? false,
    optVec3,
    num: (
      entry: PropertyEntry | undefined,
      unit: AssetExactNumber['unit'],
      boundary: CanonicalBoundary,
      span = entry?.span ?? node.span,
    ) =>
      readExactScalar(
        entry?.value,
        unit,
        boundary,
        span,
        'asset.geometry-value',
        `Geometry value must be an exact ${unit} number.`,
        (code, msg) => ctx.fail(node, code, msg, entry?.span ?? node.span),
      ),
    transform: (
      allowPivot: boolean,
      posKey: 'at' | 'offset' = 'offset',
      posOffset: AssetExactUnitVector | null = null,
      pivotOffset: AssetExactUnitVector | null = null,
    ): Transform | null => {
      const pos = optVec3(posKey, 'vec3<unit>', props.has(posKey) ? posOffset : null);
      const rot = optVec3('rotate', 'vec3<degree>', null);
      const piv = allowPivot ? optVec3('pivot', 'vec3<unit>', pivotOffset) : ZERO_VEC3;
      return pos && rot && piv
        ? { position: pos, rotation: rot, scale: ONE_VEC3, pivot: piv }
        : null;
    },
  };
};

const cubeUv = (
  [ox, oy]: readonly [number, number],
  [x, y, z]: readonly [number, number, number],
): CubeUvs => {
  const rect = (l: number, t: number, w: number, h: number): UvRect => [
    ox + l,
    oy + t,
    ox + l + w,
    oy + t + h,
  ];
  return {
    west: rect(0, z, z, y),
    north: rect(z, z, x, y),
    east: rect(z + x, z, z, y),
    south: rect(z + x + z, z, x, y),
    up: rect(z, 0, x, z),
    down: rect(z + x, 0, x, z),
  };
};

const mirroredCubeUvs = (uv: CubeUvs): CubeUvs =>
  mapCubeFaces((dir) => {
    const r = uv[dir === 'east' || dir === 'west' ? CUBE_FACE_FRAMES[dir].opposite : dir];
    return [r[2], r[1], r[0], r[3]];
  });

const flatChartRect = (chart: AssetTextureChartPlan, [w, h]: Vec2, textureId: string) => {
  const [ox, oy] = chart.origin;
  const d = chart.density;
  return {
    uv: [ox, oy, ox + w * d, oy + h * d] as UvRect,
    coverageId: `${textureId}\u0000${chart.id}`,
  };
};

const surfacePlan = (
  node: InstantiatedGeometryNode,
  state: PrimitiveState,
  layout: 'box' | 'flat',
): SurfacePlan | null => {
  const ctx = state.context;
  const s = node.surface;
  if (!s)
    return ctx.fail(
      node,
      'asset.geometry-surface',
      `${node.kind} requires one concrete surface chart binding.`,
    );
  const bindings = state.surfaces.get(s.surface.key) ?? [];
  const binding = bindings[0];
  const plan = state.planMap.get(s.surface.key);
  const chart = plan?.charts[s.chart];
  if (bindings.length !== 1 || !binding || !plan || !chart)
    return ctx.fail(
      node,
      'asset.geometry-surface',
      bindings.length > 1
        ? `Surface "${s.surface.key}" is bound more than once.`
        : `Surface "${s.surface.key}" and chart "${s.chart}" must be materialized.`,
      s.span,
    );
  if (chart.layout !== layout)
    return ctx.fail(
      node,
      'asset.geometry-surface',
      `Chart "${s.chart}" has layout ${chart.layout}, expected ${layout}.`,
      s.span,
    );
  return { plan, chart, material: binding.material };
};

const solidFaces = (surface: SurfacePlan, uv: CubeUvs): CubeFaces =>
  mapCubeFaces((dir) => ({
    enabled: true,
    textureId: surface.plan.texture.id,
    uv: uv[dir],
    rotation: 0,
  }));

const readBoxGeometry = (
  node: InstantiatedGeometryNode,
  offset: AssetExactUnitVector | null,
  state: PrimitiveState,
) => {
  const ctx = state.context;
  const r = nodeReader(ctx, node);
  const originEntry = r.props.get('at');
  const sizeEntry = r.props.get('size');
  const rawOrigin = r.vec(originEntry, 'vec3<unit>');
  const sizeExact = r.vec(sizeEntry, 'vec3<unit>');
  if (!sizeEntry || !sizeExact) return null;
  if (!positiveIntegral(sizeExact))
    return ctx.fail(node, 'asset.geometry-size', geometrySizeMessage(node.kind), sizeEntry.span);
  if (!originEntry || !rawOrigin) return null;
  const origin = shiftVec3(rawOrigin, offset);
  let endpoint: readonly AssetExactNumber[];
  try {
    endpoint = origin.map((v, i) => addExact(v, sizeExact[i]!));
  } catch (err) {
    if (!(err instanceof AssetValueNumericLimitError)) throw err;
    return ctx.fail(
      node,
      'asset.geometry-size',
      `${capKind(node.kind)} bounds exceed the exact arithmetic budget.`,
      sizeEntry.span,
    );
  }
  const from = r.vec3(origin, NUMBER_BOUNDARY, originEntry.span);
  const to = r.vec3(endpoint, NUMBER_BOUNDARY, sizeEntry.span);
  const size = r.vec3(sizeExact, INTEGER_BOUNDARY, sizeEntry.span);
  if (!from || !to || !size) return null;
  const transform = r.transform(true, 'offset', null, offset);
  const infEntry = r.props.get('inflate');
  const inflate = infEntry ? r.num(infEntry, 'unit', NUMBER_BOUNDARY, infEntry.span) : 0;
  if (inflate !== null && !isInflatedBoxValid(size, inflate))
    return ctx.fail(node, 'asset.geometry-inflate', INFLATED_BOX_MESSAGE, infEntry!.span);
  const mirror = r.bool('mirror', false);
  const surface = surfacePlan(node, state, 'box');
  if (!transform || inflate === null || mirror === null || !surface) return null;
  const d = surface.chart.density;
  const baseUv = cubeUv(surface.chart.origin, [size[0] * d, size[1] * d, size[2] * d]);
  const uvMirrorX = node.uvMirrorX === true;
  const flip = uvMirrorX !== mirror;
  const uv = flip ? mirroredCubeUvs(baseUv) : baseUv;
  return { r, from, to, sizeExact, transform, inflate, mirror, surface, uvMirrorX, flip, uv };
};

const boxNodeBase = (
  node: InstantiatedGeometryNode,
  parentId: string,
  base: NonNullable<ReturnType<typeof readBoxGeometry>>,
  faces?: CubeFaces,
) => ({
  id: node.id,
  name: node.id,
  parentId,
  bounds: { from: base.from, to: base.to },
  transform: base.transform,
  visible: base.r.visible(),
  inflate: base.inflate,
  mirror: false as const,
  faces: faces ?? solidFaces(base.surface, base.uv),
});

const lowerCube = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  state: PrimitiveState,
): CubeNode | null => {
  const ctx = state.context;
  const base = readBoxGeometry(node, offset, state);
  if (!base) return null;
  const d = BigInt(base.surface.chart.density);
  const expW = (2n * base.sizeExact[0]!.numerator + 2n * base.sizeExact[2]!.numerator) * d;
  const expH = (base.sizeExact[1]!.numerator + base.sizeExact[2]!.numerator) * d;
  if (
    expW > BigInt(MAX_SAFE) ||
    expH > BigInt(MAX_SAFE) ||
    BigInt(base.surface.chart.width) !== expW ||
    BigInt(base.surface.chart.height) !== expH
  )
    ctx.fail(
      node,
      'asset.geometry-surface',
      'Box chart dimensions must exactly match the cube box UV net.',
      node.surface!.span,
    );
  const faceByDir = new Map(
    node.children
      .filter((c) => c.kind === 'face')
      .map((c) => [c.id.slice(c.id.lastIndexOf('/') + 1), c] as const),
  );
  const textureId = base.surface.plan.texture.id;
  const faces = mapCubeFaces((dir): CubeFace => {
    const child = faceByDir.get(dir);
    if (!child) return { enabled: true, textureId, uv: base.uv[dir], rotation: 0 };
    const fr = nodeReader(ctx, child);
    if (child.surface !== null)
      ctx.fail(
        child,
        'asset.geometry-surface',
        'Face nodes cannot own surface bindings.',
        child.surface.span,
      );
    const enabled = fr.bool('enabled', true) ?? false;
    const rotEntry = fr.props.get('rotate');
    const rotVal = rotEntry ? fr.num(rotEntry, 'plain', INTEGER_BOUNDARY, rotEntry.span) : 0;
    const rawRot = rotVal === 0 || rotVal === 90 || rotVal === 180 || rotVal === 270 ? rotVal : 0;
    if (rotEntry && rotVal !== null && rotVal !== rawRot)
      ctx.fail(
        child,
        'asset.geometry-face',
        'Face rotation must be exactly 0, 90, 180, or 270 degrees.',
        rotEntry.span,
      );
    const rotation = base.flip ? (rawRot === 90 ? 270 : rawRot === 270 ? 90 : rawRot) : rawRot;
    return { enabled, textureId, uv: base.uv[dir], rotation };
  });
  const exactFaces = CUBE_FACE_DIRECTIONS.every(
    (dir) => faces[dir].enabled && (faces[dir].rotation ?? 0) === 0,
  );
  const useBoxUv =
    !base.uvMirrorX && !base.mirror && base.surface.chart.density === 1 && exactFaces;
  return {
    ...boxNodeBase(node, parentId, base, faces),
    kind: 'cube',
    geometryMode: 'axis-box',
    boxUv: useBoxUv,
    ...(useBoxUv
      ? { uvOffset: [base.surface.chart.origin[0], base.surface.chart.origin[1]] as const }
      : {}),
  };
};

const lowerTaperOrWedge = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  state: PrimitiveState,
): TaperNode | WedgeNode | null => {
  const base = readBoxGeometry(node, offset, state);
  if (!base) return null;
  const common = boxNodeBase(node, parentId, base);
  if (node.kind === 'wedge') return { ...common, kind: 'wedge', slope: node.slope ?? 'north' };
  const scaleEx = base.r.vec(base.r.props.get('top_scale'), 'vec2<ratio>');
  const topScale = scaleEx ? base.r.vec2(scaleEx, RATIO_BOUND) : null;
  if (!topScale) return null;
  const axis = node.axis ?? 'y';
  return {
    ...common,
    kind: 'taper',
    topScale,
    axis,
    ...(axis === 'x' && base.uvMirrorX ? { reversed: true as const } : {}),
  };
};

const lowerCylinder = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  state: PrimitiveState,
): SceneNode | null => {
  const ctx = state.context;
  const r = nodeReader(ctx, node);
  const origEx = r.vec(r.props.get('at'), 'vec3<unit>');
  const origin = origEx ? r.vec3(shiftVec3(origEx, offset)) : null;
  const radius = r.num(r.props.get('radius'), 'unit', NON_NEG_BOUND, node.span);
  const height = r.num(r.props.get('height'), 'unit', POS_BOUND, node.span);
  const topEntry = r.props.get('radius_top');
  const radiusTop = topEntry ? r.num(topEntry, 'unit', NON_NEG_BOUND, node.span) : radius;
  const sidesEntry = r.props.get('sides');
  const sidesNum = sidesEntry ? r.num(sidesEntry, 'plain', INTEGER_BOUNDARY, sidesEntry.span) : 8;
  const sides = sidesNum === 6 || sidesNum === 8 || sidesNum === 12 ? sidesNum : null;
  if (sidesEntry && sides === null && sidesNum !== null)
    ctx.fail(node, 'asset.geometry-value', 'Cylinder sides must be 6, 8, or 12.', sidesEntry.span);
  if (radius !== null && radiusTop !== null && radius <= 0 && radiusTop <= 0)
    return ctx.fail(
      node,
      'asset.geometry-value',
      'Cylinder requires at least one positive end radius.',
    );
  const transform = r.transform(true, 'offset', null, offset);
  const surface = surfacePlan(node, state, 'box');
  if (
    !origin ||
    radius === null ||
    height === null ||
    radiusTop === null ||
    sides === null ||
    !transform ||
    !surface
  )
    return null;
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
    visible: r.visible(),
    faces: solidFaces(surface, cubeUv(surface.chart.origin, [bw * d, bh * d, bd * d])),
  };
};

const signedUnitAxis = (entries: readonly AssetExactNumber[]): Vec3 | null => {
  if (entries.length !== 3 || entries.some((e) => e.unit !== 'unit' || e.denominator !== 1n))
    return null;
  const v: Vec3 = [
    Number(entries[0]!.numerator),
    Number(entries[1]!.numerator),
    Number(entries[2]!.numerator),
  ];
  return isSignedAxisVector(v) ? v : null;
};

const lowerPlane = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  state: PrimitiveState,
): SceneNode | null => {
  const ctx = state.context;
  const r = nodeReader(ctx, node);
  const atEntry = r.props.get('at');
  const sizeEntry = r.props.get('size');
  const uEntry = r.props.get('u_axis');
  const rawOrigin = r.vec(atEntry, 'vec3<unit>');
  const sizeEx = r.vec(sizeEntry, 'vec2<unit>');
  const uEx = r.vec(uEntry, 'vec3<unit>');
  const vEx = r.vec(r.props.get('v_axis'), 'vec3<unit>');
  if (sizeEx && !positiveIntegral(sizeEx))
    return ctx.fail(
      node,
      'asset.geometry-size',
      geometrySizeMessage(node.kind),
      sizeEntry?.span ?? node.span,
    );
  if (!rawOrigin || !sizeEx || !uEx || !vEx) return null;
  const [uAxis, vAxis] = [signedUnitAxis(uEx), signedUnitAxis(vEx)];
  if (!uAxis || !vAxis || dot3(uAxis, vAxis) !== 0)
    return ctx.fail(
      node,
      'asset.geometry-axis',
      'Plane axes must be distinct signed orthogonal unit axes.',
      uEntry?.span ?? node.span,
    );
  const normal = cross3(uAxis, vAxis);
  const orig = r.vec3(shiftVec3(rawOrigin, offset), NUMBER_BOUNDARY, atEntry?.span ?? node.span);
  const size = r.vec2(sizeEx, INTEGER_BOUNDARY, sizeEntry?.span ?? node.span);
  const transform = r.transform(true, 'at', offset, null);
  const surface = surfacePlan(node, state, 'flat');
  if (!orig || !size || !transform || !surface) return null;
  const d = surface.chart.density;
  if (surface.chart.width !== size[0] * d || surface.chart.height !== size[1] * d)
    ctx.fail(
      node,
      'asset.geometry-surface',
      'Flat chart dimensions must exactly match the plane size.',
      node.surface!.span,
    );
  const textureId = surface.plan.texture.id;
  const { uv, coverageId } = flatChartRect(surface.chart, size, textureId);
  const sidedness = surface.material === 'double' ? 'double' : 'front';
  return {
    id: node.id,
    kind: 'plane',
    name: node.id,
    parentId,
    size,
    transform,
    visible: r.visible(),
    sidedness,
    coverageId,
    basis: { normal, uAxis, vAxis, orientation: node.uvMirrorX === true ? 'mirror-u' : 'normal' },
    faces: {
      front: { enabled: true, textureId, uv, rotation: 0 },
      back: { enabled: sidedness === 'double', textureId, uv, rotation: 0 },
    },
  };
};

const lowerExpressionSlot = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  parentBounds: ParentSolidBounds | undefined,
  state: PrimitiveState,
): readonly SceneNode[] => {
  const { context: ctx, surfaces, planMap: plans, forward } = state;
  const r = nodeReader(ctx, node);
  const sizeEx = r.vec(r.props.get('size'), 'vec2<unit>');
  const size = sizeEx ? r.vec2(sizeEx) : null;
  const hasOrigin = r.props.has('at');
  const origin = r.optVec3('at', 'vec3<unit>', hasOrigin ? offset : null);
  const uAxis = r.optVec3('u_axis', 'vec3<unit>', null, [1, 0, 0]);
  const vAxis = r.optVec3('v_axis', 'vec3<unit>', null, [0, 1, 0]);
  const transform = r.transform(true);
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
      ctx.fail(
        node,
        'asset.geometry-surface',
        `Expression variant "${item.variant}" requires a flat chart.`,
        item.span,
      );
      continue;
    }
    const { uv, coverageId } = flatChartRect(chart, size, plan.texture.id);
    variantInputs.push({ variant: item.variant, textureId: plan.texture.id, uv, coverageId });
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
      visible: r.visible(),
      placement: node.placement ?? 'front',
      forward,
      parentBounds,
      hasOrigin,
      hasUAxis: r.props.has('u_axis'),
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
  ctx: GeometryContext,
): SceneNode | null => {
  if (node.kind === 'bone' && connSpan !== null) {
    const transform = connFrame ? lowerAssetFrameToBoneTransform(connFrame) : null;
    if (transform)
      return { id: node.id, kind: 'bone', name: node.id, parentId, transform, visible: true };
    return ctx.fail(
      node,
      'asset.connection-frame',
      'Socket local placement has no canonical transform.',
      connSpan,
    );
  }
  const r = nodeReader(ctx, node);
  if (node.kind === 'locator' && (node.surface !== null || node.children.length > 0))
    ctx.fail(
      node,
      'asset.invalid-geometry-scope',
      'Locator nodes cannot contain surfaces or geometry children.',
    );
  else if (node.kind === 'bone' && node.surface !== null)
    ctx.fail(node, 'asset.geometry-surface', 'Bone nodes cannot own surface chart bindings.');
  const isBone = node.kind === 'bone';
  const transform = r.transform(isBone, 'at', null, isBone ? offset : null);
  return transform
    ? {
        id: node.id,
        kind: isBone ? 'bone' : 'locator',
        name: node.id,
        parentId,
        transform,
        visible: r.visible(),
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
    for (let k = 0; k < 3; k += 1) {
      const p = r[k]! + pivot[k]! + position[k]!;
      min[k] = Math.min(min[k]!, p);
      max[k] = Math.max(max[k]!, p);
    }
  }
  return { min, max };
};

export const lowerGeometryNode = (
  node: InstantiatedGeometryNode,
  parentId: string,
  offset: AssetExactUnitVector | null,
  state: PrimitiveState,
  connFrame: AssetExactFrame | null,
  connSpan: SourceSpan | null,
  parentBounds?: ParentSolidBounds,
): readonly SceneNode[] => {
  if (node.kind === 'expression_slot')
    return lowerExpressionSlot(node, parentId, offset, parentBounds, state);
  let one: SceneNode | null = null;
  if (node.kind === 'bone' || node.kind === 'locator')
    one = lowerBoneOrLocator(node, parentId, offset, connFrame, connSpan, state.context);
  else if (node.kind === 'cube') one = lowerCube(node, parentId, offset, state);
  else if (node.kind === 'plane') one = lowerPlane(node, parentId, offset, state);
  else if (node.kind === 'cylinder') one = lowerCylinder(node, parentId, offset, state);
  else if (node.kind === 'taper' || node.kind === 'wedge')
    one = lowerTaperOrWedge(node, parentId, offset, state);
  if (!one) return [];
  const contact = state.context.props.get(node)?.get('grip_contact')?.value;
  return contact?.kind === 'boolean' && contact.value
    ? [{ ...one, tags: [...(one.tags ?? []), 'grip_contact'] }]
    : [one];
};
