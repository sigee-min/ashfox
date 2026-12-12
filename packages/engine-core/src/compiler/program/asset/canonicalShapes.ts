import { freeze } from '../../../immutable';
import { readBoxGeometry } from './canonicalPrim';
import type { UvRect } from '../../../model/identity';
import type { CubeFace, CubeFaces, SceneNode } from '../../../model/scene';
import type { InstantiatedGeometryNode, InstantiatedSocketConnection } from './ir';
import type { AssetTexturePlan } from './texture/contract';
import type { AssetExactNumber } from './value/contract';
import type { createGeometryLayout } from './canonicalLayout';
import { lowerAssetFrameToBoneTransform } from './frameLower';
import { INTEGER_BOUNDARY, MAX_SAFE } from './canonicalSupport';
import {
  CUBE_FACES,
  boolean,
  canonical,
  directionOf,
  exactNumber,
  mirroredCubeUvs,
  propertyMap,
  report,
  transformFor,
  visibleFor,
  type Context,
  type GeometryRecord,
  type PropertyEntry,
  type SurfaceBindings,
  type SurfacePlan,
} from './geometrySupport';

const FACE_ALLOWED = new Set(['enabled', 'rotation']);

const lowerFaceRotation = (
  node: InstantiatedGeometryNode,
  properties: ReadonlyMap<string, PropertyEntry>,
  context: Context,
): 0 | 90 | 180 | 270 | null => {
  const entry = properties.get('rotation');
  if (entry === undefined) return 0;
  const exact = exactNumber(entry, 'plain', context, node.sourcePath, node.span);
  const value =
    exact === null
      ? null
      : canonical(exact, INTEGER_BOUNDARY, context, node.sourcePath, entry.span);
  if (value === null) return null;
  if (value !== 0 && value !== 90 && value !== 180 && value !== 270) {
    report(
      context,
      node.sourcePath,
      entry.span,
      'asset.geometry-face',
      'Face rotation must be exactly 0, 90, 180, or 270 degrees.',
    );
    return null;
  }
  return value as 0 | 90 | 180 | 270;
};

const verifyBoxChart = (
  node: InstantiatedGeometryNode,
  size: readonly AssetExactNumber[],
  surface: SurfacePlan,
  context: Context,
): void => {
  const d = BigInt(surface.chart.density);
  const expectedWidth = (2n * size[0]!.numerator + 2n * size[2]!.numerator) * d;
  const expectedHeight = (size[1]!.numerator + size[2]!.numerator) * d;
  const chartMatches =
    expectedWidth <= BigInt(MAX_SAFE) &&
    expectedHeight <= BigInt(MAX_SAFE) &&
    BigInt(surface.chart.width) === expectedWidth &&
    BigInt(surface.chart.height) === expectedHeight;
  if (!chartMatches) {
    report(
      context,
      node.sourcePath,
      node.surface!.span,
      'asset.geometry-surface',
      'Box chart dimensions must exactly match the cube box UV net.',
    );
  }
};

const collectCubeFaces = (
  node: InstantiatedGeometryNode,
  context: Context,
): ReadonlyMap<string, InstantiatedGeometryNode> => {
  const faceByDirection = new Map<string, InstantiatedGeometryNode>();
  for (const child of node.children) {
    if (child.kind !== 'face') continue;
    const direction = directionOf(child);
    if (!CUBE_FACES.some((candidate) => candidate === direction)) {
      report(
        context,
        child.sourcePath,
        child.span,
        'asset.geometry-face',
        'Cube faces must use one of the six canonical directions.',
      );
    } else if (faceByDirection.has(direction)) {
      report(
        context,
        child.sourcePath,
        child.span,
        'asset.duplicate-geometry-face',
        `Cube face "${direction}" is declared more than once.`,
      );
    } else {
      faceByDirection.set(direction, child);
    }
  }
  return faceByDirection;
};

const mirrorFaceRotation = (rotation: 0 | 90 | 180 | 270): 0 | 90 | 180 | 270 => {
  if (rotation === 90) return 270;
  if (rotation === 270) return 90;
  return rotation;
};

const buildCubeFace = (
  direction: (typeof CUBE_FACES)[number],
  faceByDirection: ReadonlyMap<string, InstantiatedGeometryNode>,
  surface: SurfacePlan,
  uv: Readonly<Record<(typeof CUBE_FACES)[number], UvRect>>,
  flipRotation: boolean,
  context: Context,
): CubeFace => {
  const child = faceByDirection.get(direction);
  const childProperties =
    child === undefined
      ? new Map<string, PropertyEntry>()
      : propertyMap(child, FACE_ALLOWED, [], context);
  if (child !== undefined && child.surface !== null) {
    report(
      context,
      child.sourcePath,
      child.surface.span,
      'asset.geometry-surface',
      'Face nodes cannot own surface bindings.',
    );
  }
  const enabled =
    child === undefined
      ? true
      : boolean(childProperties.get('enabled'), true, context, child.sourcePath);
  const rawRot =
    child === undefined ? 0 : (lowerFaceRotation(child, childProperties, context) ?? 0);
  const rotation = flipRotation ? mirrorFaceRotation(rawRot) : rawRot;
  return freeze({
    enabled: enabled ?? false,
    textureId: surface.plan.texture.id,
    uv: uv[direction],
    rotation,
  });
};

type CubeUvs = Readonly<Record<(typeof CUBE_FACES)[number], UvRect>>;

const mapCubeFaces = (make: (direction: (typeof CUBE_FACES)[number]) => CubeFace): CubeFaces => ({
  north: make('north'),
  south: make('south'),
  east: make('east'),
  west: make('west'),
  up: make('up'),
  down: make('down'),
});

/** Box UV is the one face-state authority only when it is exact for every
 * consumer: unit density, no mirror, every face enabled and unrotated.
 * Anything else (mirror included) is baked into explicit per-face UVs. */
const resolveCubeFaces = (
  node: InstantiatedGeometryNode,
  surface: SurfacePlan,
  baseUv: CubeUvs,
  mirror: boolean,
  context: Context,
): { readonly useBoxUv: boolean; readonly faces: CubeFaces } => {
  const uvMirrorX = node.uvMirrorX === true;
  const faceByDirection = collectCubeFaces(node, context);
  const plainFaces = mapCubeFaces((direction) =>
    buildCubeFace(direction, faceByDirection, surface, baseUv, false, context),
  );
  const exactFaces = CUBE_FACES.every(
    (direction) => plainFaces[direction].enabled && (plainFaces[direction].rotation ?? 0) === 0,
  );
  const useBoxUv = !uvMirrorX && !mirror && surface.chart.density === 1 && exactFaces;
  if (useBoxUv || uvMirrorX === mirror) return { useBoxUv, faces: plainFaces };
  const mirroredUv = mirroredCubeUvs(baseUv);
  return {
    useBoxUv,
    faces: mapCubeFaces((direction) =>
      freeze({
        ...plainFaces[direction],
        uv: mirroredUv[direction],
        rotation: mirrorFaceRotation(plainFaces[direction].rotation ?? 0),
      }),
    ),
  };
};

export const lowerCube = (
  record: GeometryRecord,
  parentId: string,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode | null => {
  const node = record.node;
  const base = readBoxGeometry(node, surfaces, plans, context);
  if (base === null) return null;
  const { properties, from, to, sizeExact, transform, inflate, mirror, surface, baseUv } = base;
  verifyBoxChart(node, sizeExact, surface, context);
  const { useBoxUv, faces } = resolveCubeFaces(node, surface, baseUv, mirror, context);
  return {
    id: node.id,
    kind: 'cube',
    name: node.id,
    parentId,
    geometryMode: 'axis-box',
    bounds: { from, to },
    transform,
    visible: visibleFor(properties, context, node),
    inflate,
    mirror: false,
    boxUv: useBoxUv,
    ...(useBoxUv ? { uvOffset: freeze([surface.chart.origin[0], surface.chart.origin[1]]) } : {}),
    faces,
  };
};

export const lowerLocator = (
  record: GeometryRecord,
  parentId: string,
  context: Context,
): SceneNode | null => {
  const node = record.node;
  const properties = propertyMap(node, new Set(['position', 'rotation', 'visible']), [], context);
  if (node.surface !== null || node.children.length > 0) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.invalid-geometry-scope',
      'Locator nodes cannot contain surfaces or geometry children.',
    );
  }
  const transform = transformFor(properties, context, node.sourcePath, node.span, false);
  return transform === null
    ? null
    : {
        id: node.id,
        kind: 'locator',
        name: node.id,
        parentId,
        transform,
        visible: visibleFor(properties, context, node),
      };
};

const lowerPrivateBone = (
  record: GeometryRecord,
  parentId: string,
  context: Context,
): SceneNode | null => {
  const node = record.node;
  const properties = propertyMap(
    node,
    new Set(['position', 'rotation', 'pivot', 'visible']),
    [],
    context,
  );
  if (node.surface !== null) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.geometry-surface',
      'Bone nodes cannot own surface chart bindings.',
    );
  }
  const transform = transformFor(properties, context, node.sourcePath, node.span, true);
  return transform === null
    ? null
    : {
        id: node.id,
        kind: 'bone',
        name: node.id,
        parentId,
        transform,
        visible: visibleFor(properties, context, node),
      };
};

export const lowerGeometryBone = (
  record: GeometryRecord,
  parent: string,
  layout: ReturnType<typeof createGeometryLayout>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  context: Context,
): SceneNode | null => {
  const connection = connections.get(record.node.id);
  if (connection === undefined) return lowerPrivateBone(record, parent, context);
  const frame = layout.connectionFrame(connection);
  const transform = frame === null ? null : lowerAssetFrameToBoneTransform(frame);
  if (transform !== null) {
    return {
      id: record.node.id,
      kind: 'bone',
      name: record.node.id,
      parentId: parent,
      transform,
      visible: true,
    };
  }
  report(
    context,
    record.node.sourcePath,
    connection.span,
    'asset.connection-frame',
    'Socket local placement has no canonical transform.',
  );
  return null;
};
