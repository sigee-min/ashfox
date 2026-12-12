import { freeze } from '../../../immutable';
import { INFLATED_BOX_MESSAGE, isInflatedBoxValid } from '../../../model/boxExtent';
import { cylinderChartBox } from '../../../model/cylinderLayout';
import type { UvRect, Vec2 } from '../../../model/identity';
import type { CubeFaces, SceneNode, TaperNode, WedgeNode } from '../../../model/scene';
import type { InstantiatedGeometryNode } from './ir';
import type { AssetTexturePlan } from './texture/contract';
import { AssetValueNumericLimitError, type AssetExactNumber } from './value/contract';
import { INTEGER_BOUNDARY, MAX_SAFE, NUMBER_BOUNDARY } from './canonicalSupport';
import {
  CUBE_FACES,
  addExact,
  boolean,
  canonical,
  cubeUv,
  exactNumber,
  exactToVector2,
  exactToVector3,
  exactVector,
  geometrySizeMessage,
  mirroredCubeUvs,
  positiveIntegral,
  propertyMap,
  report,
  surfacePlan,
  transformFor,
  visibleFor,
  type Context,
  type GeometryRecord,
  type PropertyEntry,
  type SurfaceBindings,
  type SurfacePlan,
} from './geometrySupport';

const BOX_ALLOWED = new Set([
  'origin',
  'size',
  'position',
  'rotation',
  'pivot',
  'visible',
  'inflate',
  'mirror',
]);

const TAPER_ALLOWED = new Set([...BOX_ALLOWED, 'top_scale']);

const CYLINDER_ALLOWED = new Set([
  'origin',
  'radius',
  'radius_top',
  'height',
  'sides',
  'position',
  'rotation',
  'pivot',
  'visible',
]);

const RATIO_BOUNDARY = Object.freeze({ minimum: 0, maximum: 1000, integral: false });
const POSITIVE_BOUNDARY = Object.freeze({ minimum: 1e-4, maximum: MAX_SAFE, integral: false });

const buildPrimitiveFaces = (
  surface: SurfacePlan,
  uv: Readonly<Record<(typeof CUBE_FACES)[number], UvRect>>,
): CubeFaces => ({
  north: freeze({ enabled: true, textureId: surface.plan.texture.id, uv: uv.north, rotation: 0 }),
  south: freeze({ enabled: true, textureId: surface.plan.texture.id, uv: uv.south, rotation: 0 }),
  east: freeze({ enabled: true, textureId: surface.plan.texture.id, uv: uv.east, rotation: 0 }),
  west: freeze({ enabled: true, textureId: surface.plan.texture.id, uv: uv.west, rotation: 0 }),
  up: freeze({ enabled: true, textureId: surface.plan.texture.id, uv: uv.up, rotation: 0 }),
  down: freeze({ enabled: true, textureId: surface.plan.texture.id, uv: uv.down, rotation: 0 }),
});

const readBoxInflate = (
  entry: PropertyEntry | undefined,
  size: readonly number[],
  context: Context,
  node: InstantiatedGeometryNode,
): number | null => {
  if (entry === undefined) return 0;
  const exact = exactNumber(entry, 'unit', context, node.sourcePath, entry.span);
  if (exact === null) return null;
  const inflate = canonical(exact, NUMBER_BOUNDARY, context, node.sourcePath, entry.span);
  if (inflate === null || isInflatedBoxValid(size, inflate)) return inflate;
  report(context, node.sourcePath, entry.span, 'asset.geometry-inflate', INFLATED_BOX_MESSAGE);
  return null;
};

const readBoxExtents = (
  node: InstantiatedGeometryNode,
  properties: ReadonlyMap<string, PropertyEntry>,
  context: Context,
) => {
  const { sourcePath: path, span } = node;
  const originEntry = properties.get('origin');
  const sizeEntry = properties.get('size');
  const origin = exactVector(originEntry, 'vec3<unit>', context, path, span);
  const sizeExact = exactVector(sizeEntry, 'vec3<unit>', context, path, span);
  if (!sizeEntry || !sizeExact) return null;
  if (!positiveIntegral(sizeExact)) {
    report(context, path, sizeEntry.span, 'asset.geometry-size', geometrySizeMessage(node.kind));
    return null;
  }
  if (!originEntry || !origin) return null;
  let endpoint: readonly AssetExactNumber[];
  try {
    endpoint = origin.map((value, axis) => addExact(value, sizeExact[axis]!));
  } catch (error) {
    if (!(error instanceof AssetValueNumericLimitError)) throw error;
    report(
      context,
      path,
      sizeEntry.span,
      'asset.geometry-size',
      `${node.kind.charAt(0).toUpperCase()}${node.kind.slice(1)} bounds exceed the exact arithmetic budget.`,
    );
    return null;
  }
  const from = exactToVector3(origin, NUMBER_BOUNDARY, context, path, originEntry.span);
  const to = exactToVector3(endpoint, NUMBER_BOUNDARY, context, path, sizeEntry.span);
  const size = exactToVector3(sizeExact, INTEGER_BOUNDARY, context, path, sizeEntry.span);
  return from && to && size ? { from, to, size, sizeExact } : null;
};

export const readBoxGeometry = (
  node: InstantiatedGeometryNode,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
) => {
  const properties =
    node.kind === 'taper'
      ? propertyMap(node, TAPER_ALLOWED, ['origin', 'size', 'top_scale'], context)
      : propertyMap(node, BOX_ALLOWED, ['origin', 'size'], context);
  const extents = readBoxExtents(node, properties, context);
  if (!extents) return null;
  const transform = transformFor(properties, context, node.sourcePath, node.span, true);
  const inflate = readBoxInflate(properties.get('inflate'), extents.size, context, node);
  const mirror = boolean(properties.get('mirror'), false, context, node.sourcePath);
  const surface = surfacePlan(node, surfaces, plans, context, 'box');
  if (!transform || inflate === null || mirror === null || !surface) return null;
  const d = surface.chart.density;
  const baseUv = cubeUv(surface.chart.origin, [
    extents.size[0] * d,
    extents.size[1] * d,
    extents.size[2] * d,
  ]);
  return {
    properties,
    from: extents.from,
    to: extents.to,
    sizeExact: extents.sizeExact,
    transform,
    inflate,
    mirror,
    surface,
    baseUv,
  };
};

const primitiveFaces = (
  node: InstantiatedGeometryNode,
  base: NonNullable<ReturnType<typeof readBoxGeometry>>,
) => {
  const bakedMirror = (node.uvMirrorX === true) !== base.mirror;
  return buildPrimitiveFaces(
    base.surface,
    bakedMirror ? mirroredCubeUvs(base.baseUv) : base.baseUv,
  );
};

const lowerTaper = (
  record: GeometryRecord,
  parentId: string,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode | null => {
  const node = record.node;
  const base = readBoxGeometry(node, surfaces, plans, context);
  if (base === null) return null;
  const scaleExact = exactVector(
    base.properties.get('top_scale'),
    'vec2<ratio>',
    context,
    node.sourcePath,
    node.span,
  );
  const topScale: Vec2 | null =
    scaleExact === null
      ? null
      : exactToVector2(scaleExact, RATIO_BOUNDARY, context, node.sourcePath, node.span);
  if (topScale === null) return null;
  const axis = node.axis ?? 'y';
  const res: TaperNode = {
    id: node.id,
    kind: 'taper',
    name: node.id,
    parentId,
    bounds: { from: base.from, to: base.to },
    topScale,
    axis,
    // Only an x-taper is asymmetric under the x mirror; its cap moves to the other end.
    ...(axis === 'x' && node.uvMirrorX === true ? { reversed: true as const } : {}),
    transform: base.transform,
    visible: visibleFor(base.properties, context, node),
    inflate: base.inflate,
    mirror: false,
    faces: primitiveFaces(node, base),
  };
  return res;
};

const lowerWedge = (
  record: GeometryRecord,
  parentId: string,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode | null => {
  const node = record.node;
  const base = readBoxGeometry(node, surfaces, plans, context);
  if (base === null) return null;
  const res: WedgeNode = {
    id: node.id,
    kind: 'wedge',
    name: node.id,
    parentId,
    bounds: { from: base.from, to: base.to },
    slope: node.slope ?? 'north',
    transform: base.transform,
    visible: visibleFor(base.properties, context, node),
    inflate: base.inflate,
    mirror: false,
    faces: primitiveFaces(node, base),
  };
  return res;
};

const readUnitProp = (
  entry: ReturnType<typeof propertyMap> extends ReadonlyMap<string, infer V>
    ? V | undefined
    : never,
  boundary: Readonly<{ minimum: number; maximum: number; integral: boolean }>,
  context: Context,
  node: InstantiatedGeometryNode,
): number | null => {
  const exact = exactNumber(entry, 'unit', context, node.sourcePath, node.span);
  return exact === null ? null : canonical(exact, boundary, context, node.sourcePath, node.span);
};

const readCylinderSides = (
  properties: ReturnType<typeof propertyMap>,
  context: Context,
  node: InstantiatedGeometryNode,
): 6 | 8 | 12 | null => {
  const sidesEntry = properties.get('sides');
  if (sidesEntry === undefined) return 8;
  const sidesExact = exactNumber(sidesEntry, 'plain', context, node.sourcePath, node.span);
  if (sidesExact === null) return null;
  const sidesNum = canonical(
    sidesExact,
    INTEGER_BOUNDARY,
    context,
    node.sourcePath,
    sidesEntry.span,
  );
  if (sidesNum === 6 || sidesNum === 8 || sidesNum === 12) return sidesNum;
  if (sidesNum !== null) {
    report(
      context,
      node.sourcePath,
      sidesEntry.span,
      'asset.geometry-value',
      'Cylinder sides must be 6, 8, or 12.',
    );
  }
  return null;
};

const NON_NEGATIVE_BOUNDARY = Object.freeze({ minimum: 0, maximum: MAX_SAFE, integral: false });

const readCylinderDims = (
  properties: ReturnType<typeof propertyMap>,
  context: Context,
  node: InstantiatedGeometryNode,
) => {
  const originExact = exactVector(
    properties.get('origin'),
    'vec3<unit>',
    context,
    node.sourcePath,
    node.span,
  );
  const origin = originExact
    ? exactToVector3(originExact, NUMBER_BOUNDARY, context, node.sourcePath, node.span)
    : null;
  const radius = readUnitProp(properties.get('radius'), NON_NEGATIVE_BOUNDARY, context, node);
  const height = readUnitProp(properties.get('height'), POSITIVE_BOUNDARY, context, node);
  const topEntry = properties.get('radius_top');
  const radiusTop =
    topEntry === undefined ? radius : readUnitProp(topEntry, NON_NEGATIVE_BOUNDARY, context, node);
  const sides = readCylinderSides(properties, context, node);
  if (radius !== null && radiusTop !== null && radius <= 0 && radiusTop <= 0) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.geometry-value',
      'Cylinder requires at least one positive end radius.',
    );
    return null;
  }
  if (!origin || radius === null || height === null || radiusTop === null || sides === null) {
    return null;
  }
  return { origin, radius, height, radiusTop, sides };
};

const lowerCylinder = (
  record: GeometryRecord,
  parentId: string,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode | null => {
  const node = record.node;
  const properties = propertyMap(node, CYLINDER_ALLOWED, ['origin', 'radius', 'height'], context);
  const dims = readCylinderDims(properties, context, node);
  const transform = transformFor(properties, context, node.sourcePath, node.span, true);
  const surface = surfacePlan(node, surfaces, plans, context, 'box');
  if (!dims || !transform || !surface) return null;
  const { origin, radius, height, radiusTop, sides } = dims;
  const d = surface.chart.density;
  const [boxW, boxH, boxD] = cylinderChartBox(radius, radiusTop, height);
  const uv = cubeUv(surface.chart.origin, [boxW * d, boxH * d, boxD * d]);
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
    visible: visibleFor(properties, context, node),
    faces: buildPrimitiveFaces(surface, uv),
  };
};

/** Lower extended geometry primitive kinds (`taper`, `wedge`, `cylinder`). */
export const lowerCustomPrimRecord = (
  record: GeometryRecord,
  parentId: string,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode | null => {
  if (record.node.kind === 'taper') return lowerTaper(record, parentId, surfaces, plans, context);
  if (record.node.kind === 'wedge') return lowerWedge(record, parentId, surfaces, plans, context);
  if (record.node.kind === 'cylinder')
    return lowerCylinder(record, parentId, surfaces, plans, context);
  return null;
};
