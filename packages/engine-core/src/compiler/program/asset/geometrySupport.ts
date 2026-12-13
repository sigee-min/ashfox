import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import { choices } from '@ashfox/internal-contracts';
import { geometryKinds } from '../../../project/program/asset/geometryKinds';
import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import type { UvRect, Vec2, Vec3 } from '../../../model/identity';
import {
  CUBE_FACE_FRAMES,
  mapCubeFaces,
  type CubeFaceDirection,
  type Transform,
} from '../../../model/scene';
import type {
  InstantiatedAssetIr,
  InstantiatedComponentInstance,
  InstantiatedGeometryNode,
} from './ir';
import type { AssetTextureChartPlan, AssetTexturePlan } from './texture/contract';
import {
  assetExactNumber,
  isAssetNumberValueShape,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetValue,
  type AssetVectorValue,
} from './value/contract';
import { NUMBER_BOUNDARY } from './canonicalSupport';
import { toAssetCanonicalNumber } from './value/evaluate';

export type CubeUvs = Readonly<Record<CubeFaceDirection, UvRect>>;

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

export interface PropertyEntry {
  readonly value: AssetValue;
  readonly span: SourceSpan;
}

export interface GeometryRecord {
  readonly node: InstantiatedGeometryNode;
  readonly instance: InstantiatedComponentInstance;
  readonly parentNodeId: string | null;
}

export interface SurfacePlan {
  readonly plan: AssetTexturePlan;
  readonly chart: AssetTextureChartPlan;
  readonly material: 'opaque' | 'cutout' | 'double';
}

export const report = (
  context: Context,
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
): void => {
  context.failed = true;
  context.issue(path, span, code, message, hint, details);
};

export const propertyMap = (
  node: InstantiatedGeometryNode,
  context: Context,
): ReadonlyMap<string, PropertyEntry> => {
  const result = new Map<string, PropertyEntry>();
  if (!Object.hasOwn(geometryKinds, node.kind)) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.invalid-geometry-scope',
      `Unknown geometry kind "${node.kind}".`,
    );
    return result;
  }
  const { fields, required } = geometryKinds[node.kind];
  for (const property of node.properties) {
    if (!Object.hasOwn(fields, property.name)) {
      const suggestion = choices(property.name, Object.keys(fields));
      report(
        context,
        node.sourcePath,
        property.span,
        'asset.invalid-geometry-property',
        `Property "${property.name}" is not allowed on a ${node.kind}.`,
        docsHint('model'),
        suggestion,
      );
      continue;
    }
    if (result.has(property.name)) {
      report(
        context,
        node.sourcePath,
        property.span,
        'asset.duplicate-geometry-property',
        `Geometry property "${property.name}" is declared more than once.`,
      );
      continue;
    }
    result.set(property.name, { value: property.value, span: property.span });
  }
  for (const name of required)
    if (!result.has(name)) {
      report(
        context,
        node.sourcePath,
        node.span,
        'asset.missing-geometry-property',
        `A ${node.kind} requires an explicit "${name}" property.`,
      );
    }
  return result;
};

export const exactNumber = (
  entry: PropertyEntry | undefined,
  unit: AssetExactNumber['unit'],
  context: Context,
  path: string,
  ownerSpan: SourceSpan,
): AssetExactNumber | null => {
  if (
    entry === undefined ||
    entry.value.kind !== 'number' ||
    !isAssetNumberValueShape(entry.value) ||
    entry.value.value.unit !== unit ||
    entry.value.type !== (unit === 'plain' ? 'integer' : unit)
  ) {
    report(
      context,
      path,
      entry?.span ?? ownerSpan,
      'asset.geometry-value',
      `Geometry value must be an exact ${unit} number.`,
    );
    return null;
  }
  return entry.value.value;
};

interface VectorShape {
  readonly length: number;
  readonly unit: 'unit' | 'texel' | 'degree' | 'ratio';
}

const VECTOR_SHAPES: Readonly<Record<AssetVectorValue['type'], VectorShape>> = Object.freeze({
  'vec2<unit>': { length: 2, unit: 'unit' },
  'vec2<ratio>': { length: 2, unit: 'ratio' },
  'vec2<texel>': { length: 2, unit: 'texel' },
  texel_rect: { length: 4, unit: 'texel' },
  'vec3<unit>': { length: 3, unit: 'unit' },
  'vec3<degree>': { length: 3, unit: 'degree' },
  'vec3<ratio>': { length: 3, unit: 'ratio' },
});

/** Number components of a well-shaped vector of exactly the requested type. */
const vectorComponents = (
  value: AssetValue,
  type: AssetVectorValue['type'],
): readonly AssetNumberValue[] | null => {
  if (value.kind !== 'vector' || value.type !== type || !Array.isArray(value.values)) return null;
  const components = value.values;
  return components.length === VECTOR_SHAPES[type].length &&
    components.every((component) => isAssetNumberValueShape(component))
    ? components
    : null;
};

export const exactVector = (
  entry: PropertyEntry | undefined,
  type: AssetVectorValue['type'],
  context: Context,
  path: string,
  ownerSpan: SourceSpan,
): readonly AssetExactNumber[] | null => {
  const components = entry === undefined ? null : vectorComponents(entry.value, type);
  if (entry === undefined || components === null) {
    report(
      context,
      path,
      entry?.span ?? ownerSpan,
      'asset.geometry-value',
      `Geometry value must be an exact ${type} vector.`,
    );
    return null;
  }
  const { unit } = VECTOR_SHAPES[type];
  if (components.some((value) => value.value.unit !== unit || value.type !== unit)) {
    report(
      context,
      path,
      entry.span,
      'asset.geometry-value',
      `Geometry vector components must use ${unit}.`,
    );
    return null;
  }
  return components.map((value) => value.value);
};

export const canonical = (
  value: AssetExactNumber,
  boundary: Readonly<{
    readonly minimum: number;
    readonly maximum: number;
    readonly integral: boolean;
  }>,
  context: Context,
  path: string,
  span: SourceSpan,
): number | null => {
  const result = toAssetCanonicalNumber(value, boundary, span);
  if (!result.ok) {
    for (const diagnostic of result.diagnostics)
      report(context, path, diagnostic.span, diagnostic.code, diagnostic.message);
    return null;
  }
  return result.value === 0 ? 0 : result.value;
};

const vector3 = (values: readonly [number, number, number]): Vec3 =>
  freeze([values[0], values[1], values[2]]);
const vector2 = (values: readonly [number, number]): Vec2 => freeze([values[0], values[1]]);
const zero = (): Vec3 => vector3([0, 0, 0]);

export const exactToVector3 = (
  entries: readonly AssetExactNumber[],
  boundary: Readonly<{
    readonly minimum: number;
    readonly maximum: number;
    readonly integral: boolean;
  }>,
  context: Context,
  path: string,
  span: SourceSpan,
): Vec3 | null => {
  if (entries.length !== 3) return null;
  const values = entries.map((entry) => canonical(entry, boundary, context, path, span));
  return values.some((value): value is null => value === null)
    ? null
    : vector3([values[0]!, values[1]!, values[2]!]);
};

export const exactToVector2 = (
  entries: readonly AssetExactNumber[],
  boundary: Readonly<{
    readonly minimum: number;
    readonly maximum: number;
    readonly integral: boolean;
  }>,
  context: Context,
  path: string,
  span: SourceSpan,
): Vec2 | null => {
  if (entries.length !== 2) return null;
  const values = entries.map((entry) => canonical(entry, boundary, context, path, span));
  return values.some((value): value is null => value === null)
    ? null
    : vector2([values[0]!, values[1]!]);
};

export const boolean = (
  entry: PropertyEntry | undefined,
  fallback: boolean,
  context: Context,
  path: string,
): boolean | null => {
  if (entry === undefined) return fallback;
  if (
    entry.value.kind !== 'boolean' ||
    entry.value.type !== 'bool' ||
    typeof entry.value.value !== 'boolean'
  ) {
    report(context, path, entry.span, 'asset.geometry-value', 'Geometry value must be boolean.');
    return null;
  }
  return entry.value.value;
};

export const transformFor = (
  properties: ReadonlyMap<string, PropertyEntry>,
  context: Context,
  path: string,
  ownerSpan: SourceSpan,
  allowPivot: boolean,
  positionFallback: Vec3 = zero(),
): Transform | null => {
  const readOptional = (
    name: string,
    type: AssetVectorValue['type'],
    fallback: Vec3,
  ): Vec3 | null => {
    const entry = properties.get(name);
    if (entry === undefined) return fallback;
    const exact = exactVector(entry, type, context, path, ownerSpan);
    return exact === null
      ? null
      : exactToVector3(exact, NUMBER_BOUNDARY, context, path, entry.span);
  };
  const position = readOptional('position', 'vec3<unit>', positionFallback);
  const rotation = readOptional('rotation', 'vec3<degree>', zero());
  const pivot = allowPivot ? readOptional('pivot', 'vec3<unit>', zero()) : zero();
  if (position === null || rotation === null || pivot === null) return null;
  return { position, rotation, scale: vector3([1, 1, 1]), pivot };
};

export const visibleFor = (
  properties: ReadonlyMap<string, PropertyEntry>,
  context: Context,
  node: InstantiatedGeometryNode,
): boolean => boolean(properties.get('visible'), true, context, node.sourcePath) ?? false;

export const addExact = (left: AssetExactNumber, right: AssetExactNumber): AssetExactNumber =>
  assetExactNumber(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
    left.unit,
  );

export const positiveIntegral = (entries: readonly AssetExactNumber[]): boolean =>
  entries.every(
    (entry) => entry.denominator === 1n && entry.numerator > 0n && entry.unit !== 'plain',
  );

/** The one `asset.geometry-size` message for box and plane sizes. */
export const geometrySizeMessage = (kind: string): string =>
  `${kind.charAt(0).toUpperCase()}${kind.slice(1)} size must contain positive integral unit components.`;

export const cubeUv = (
  origin: readonly [number, number],
  size: readonly [number, number, number],
): CubeUvs => {
  const [x, y, z] = size;
  const [ox, oy] = origin;
  const rect = (left: number, top: number, width: number, height: number): UvRect =>
    freeze([ox + left, oy + top, ox + left + width, oy + top + height]);
  return freeze({
    west: rect(0, z, z, y),
    north: rect(z, z, x, y),
    east: rect(z + x, z, z, y),
    south: rect(z + x + z, z, x, y),
    up: rect(z, 0, x, z),
    down: rect(z + x, 0, x, z),
  });
};

const flipRectU = (rect: UvRect): UvRect => freeze([rect[2], rect[1], rect[0], rect[3]]);

/** The x-mirror of a box face net: every rect flipped in `u`, east and west exchanged. */
export const mirroredCubeUvs = (uv: CubeUvs): CubeUvs =>
  mapCubeFaces((direction) => {
    const source =
      direction === 'east' || direction === 'west'
        ? CUBE_FACE_FRAMES[direction].opposite
        : direction;
    return flipRectU(uv[source]);
  });

export const directionOf = (node: InstantiatedGeometryNode): string => {
  const index = node.id.lastIndexOf('/');
  return index < 0 ? node.id : node.id.slice(index + 1);
};

export type SurfaceBindings = ReadonlyMap<string, InstantiatedAssetIr['surfaces']>;

const validChartBounds = (plan: AssetTexturePlan, chart: AssetTextureChartPlan): boolean =>
  Number.isSafeInteger(plan.texture.width) &&
  Number.isSafeInteger(plan.texture.height) &&
  plan.texture.width > 0 &&
  plan.texture.height > 0 &&
  Number.isSafeInteger(chart.origin[0]) &&
  Number.isSafeInteger(chart.origin[1]) &&
  chart.origin[0] >= 0 &&
  chart.origin[1] >= 0 &&
  Number.isSafeInteger(chart.width) &&
  Number.isSafeInteger(chart.height) &&
  chart.width > 0 &&
  chart.height > 0 &&
  chart.origin[0] + chart.width <= plan.texture.width &&
  chart.origin[1] + chart.height <= plan.texture.height &&
  typeof plan.texture.id === 'string' &&
  plan.texture.id.length > 0;

const resolveMaterializedSurface = (
  node: InstantiatedGeometryNode,
  surface: NonNullable<InstantiatedGeometryNode['surface']>,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SurfacePlan | null => {
  const bindings = surfaces.get(surface.surface.key) ?? [];
  const binding = bindings[0];
  const plan = plans.get(surface.surface.key);
  const chart = plan?.charts[surface.chart];
  if (
    bindings.length !== 1 ||
    binding === undefined ||
    plan === undefined ||
    chart === undefined ||
    plan.surfaceSymbol.key !== surface.surface.key
  ) {
    report(
      context,
      node.sourcePath,
      surface.span,
      'asset.geometry-surface',
      bindings.length > 1
        ? `Surface "${surface.surface.key}" is bound more than once.`
        : `Surface "${surface.surface.key}" and chart "${surface.chart}" must be materialized.`,
    );
    return null;
  }
  return freeze({ plan, chart, material: binding.material });
};

export const surfacePlan = (
  node: InstantiatedGeometryNode,
  surfaces: SurfaceBindings,
  plans: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
  layout: 'box' | 'flat',
): SurfacePlan | null => {
  const surface = node.surface;
  if (surface === null) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.geometry-surface',
      `${node.kind} requires one concrete surface chart binding.`,
    );
    return null;
  }
  const resolved = resolveMaterializedSurface(node, surface, surfaces, plans, context);
  if (resolved === null) return null;
  if (resolved.chart.layout !== layout) {
    report(
      context,
      node.sourcePath,
      surface.span,
      'asset.geometry-surface',
      `Chart "${surface.chart}" has layout ${resolved.chart.layout}, expected ${layout}.`,
    );
    return null;
  }
  if (!validChartBounds(resolved.plan, resolved.chart)) {
    report(
      context,
      node.sourcePath,
      surface.span,
      'asset.geometry-surface',
      `Chart "${surface.chart}" is outside its concrete texture atlas.`,
    );
    return null;
  }
  return resolved;
};

export const signedAxis = (entries: readonly AssetExactNumber[]): Vec3 | null => {
  if (
    entries.length !== 3 ||
    entries.some(
      (entry) =>
        entry.unit !== 'unit' ||
        entry.denominator !== 1n ||
        ![-1n, 0n, 1n].includes(entry.numerator),
    )
  )
    return null;
  const values = entries.map((entry) =>
    entry.numerator === -1n ? -1 : entry.numerator === 0n ? 0 : 1,
  );
  return values.filter((value) => value !== 0).length === 1
    ? vector3([values[0]!, values[1]!, values[2]!])
    : null;
};
