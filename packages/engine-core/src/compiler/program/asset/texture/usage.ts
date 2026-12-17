import { compareText, declFailure, type DiagnosticDetails } from '@ashfox/internal-contracts';
import { freeze } from '../../../../immutable';
import { cylinderChartBox } from '../../../../model/cylinderLayout';
import type { AssetDiagnostic } from '../../../../project/program/asset/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';
import { geometrySizeMessage, positiveIntegral } from '../geometryPrimitives';
import {
  ASSET_BUDGET,
  type InstantiatedComponentInstance,
  type InstantiatedGeometryNode,
} from '../ir';
import { type AssetTextureUsage } from './contract';
import { isAssetNumberValueShape, type AssetNumberValue, type AssetValue } from '../value';
import { toAssetCanonicalNumber } from '../valueEval';

// ── Geometry usage collection ────────────────────────────────────────────────────────────────

export const MAX_DIAGNOSTICS = ASSET_BUDGET.diagnostics;
const TEXTURE_SIZE_BOUNDARY = Object.freeze({
  minimum: 1,
  maximum: TEXTURE_MAX_RESOLUTION,
  integral: true,
});
const BOX_SHAPE_KINDS = new Set(['cube', 'taper', 'wedge']);
const SURFACE_NODE_KINDS = new Set(['cube', 'plane', 'taper', 'wedge', 'cylinder']);

export interface Location {
  readonly path: string;
  readonly span: SourceSpan;
}

export interface CollectedUsage extends AssetTextureUsage {
  readonly surfaceKey: string;
}

export const addIssue = (
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
  location: Location,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
): void => {
  const key = `${location.path}\u0000${location.span.start.offset}\u0000${location.span.end.offset}\u0000${code}\u0000${message}`;
  if (seen.has(key) || diagnostics.length >= MAX_DIAGNOSTICS) return;
  seen.add(key);
  diagnostics.push(
    freeze({
      ...declFailure(code, message, location.span, details),
      path: location.path,
      ...(hint !== undefined ? { hint } : {}),
    }),
  );
};

export const compareUsage = (left: CollectedUsage, right: CollectedUsage): number =>
  compareText(left.surfaceKey, right.surfaceKey) ||
  compareText(left.chart, right.chart) ||
  compareText(left.path, right.path) ||
  left.span.start.offset - right.span.start.offset ||
  compareText(JSON.stringify(left.shape), JSON.stringify(right.shape));

const unitVector = (
  value: AssetValue,
  type: 'vec2<unit>' | 'vec3<unit>',
): readonly AssetNumberValue[] | null => {
  if (
    value === null ||
    typeof value !== 'object' ||
    value.kind !== 'vector' ||
    value.type !== type ||
    !Array.isArray(value.values) ||
    value.values.length !== (type === 'vec2<unit>' ? 2 : 3) ||
    !value.values.every(isAssetNumberValueShape) ||
    value.values.some((entry) => entry.type !== 'unit' || entry.value.unit !== 'unit')
  ) {
    return null;
  }
  return value.values;
};

const readUnitInt = (
  value: AssetNumberValue,
  location: Location,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): number | null => {
  if (!isAssetNumberValueShape(value) || value.type !== 'unit' || value.value.unit !== 'unit') {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      'Geometry dimensions require exact unit values.',
    );
    return null;
  }
  const result = toAssetCanonicalNumber(value.value, TEXTURE_SIZE_BOUNDARY, location.span);
  if (!result.ok) {
    for (const item of result.diagnostics)
      addIssue(diagnostics, seen, location, item.code, item.message);
    return null;
  }
  return result.value;
};

const readCylinderDim = (
  value: AssetValue | undefined,
  minimum: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): number | null => {
  if (
    value === undefined ||
    !isAssetNumberValueShape(value as AssetNumberValue) ||
    (value as AssetNumberValue).value.unit !== 'unit'
  ) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      'Cylinder dimensions require exact unit values.',
    );
    return null;
  }
  const num = toAssetCanonicalNumber(
    (value as AssetNumberValue).value,
    { minimum, maximum: TEXTURE_MAX_RESOLUTION, integral: false },
    location.span,
  );
  if (!num.ok) {
    for (const item of num.diagnostics)
      addIssue(diagnostics, seen, location, item.code, item.message);
    return null;
  }
  return num.value;
};

const collectCylinderUsage = (
  node: InstantiatedGeometryNode,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): CollectedUsage | null => {
  const location: Location = { path: node.sourcePath, span: node.span };
  const props = Array.isArray(node.properties) ? node.properties : [];
  const radius = readCylinderDim(
    props.find((p) => p.name === 'radius')?.value,
    0,
    location,
    diagnostics,
    seen,
  );
  const height = readCylinderDim(
    props.find((p) => p.name === 'height')?.value,
    1e-4,
    location,
    diagnostics,
    seen,
  );
  if (radius === null || height === null) return null;
  const topProp = props.find((p) => p.name === 'radius_top')?.value;
  const radiusTop =
    topProp === undefined ? radius : readCylinderDim(topProp, 0, location, diagnostics, seen);
  if (radiusTop === null) return null;
  if (Math.max(radius, radiusTop) <= 0) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      'Cylinder requires at least one positive end radius.',
    );
    return null;
  }
  const size = cylinderChartBox(radius, radiusTop, height);
  if (size.some((v) => v > TEXTURE_MAX_RESOLUTION)) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      `Cylinder chart box exceeds ${TEXTURE_MAX_RESOLUTION} units.`,
    );
    return null;
  }
  return freeze({
    surfaceKey: node.surface!.surface.key,
    path: node.sourcePath,
    chart: node.surface!.chart,
    shape: freeze({
      kind: 'box' as const,
      size: freeze([size[0], size[1], size[2]]),
    }),
    span: node.span,
  });
};

const collectSurfaceNodeUsage = (
  node: InstantiatedGeometryNode,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): CollectedUsage | null => {
  if (node.kind === 'cylinder') return collectCylinderUsage(node, diagnostics, seen);
  const location: Location = { path: node.sourcePath, span: node.span };
  const props = Array.isArray(node.properties) ? node.properties : [];
  const sizes = props.filter((p) => p.name === 'size');
  if (sizes.length !== 1) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-size',
      `A ${node.kind} requires exactly one size property.`,
    );
    return null;
  }
  const size = sizes[0]!;
  const isBox = BOX_SHAPE_KINDS.has(node.kind);
  const values = unitVector(size.value, isBox ? 'vec3<unit>' : 'vec2<unit>');
  if (values === null) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: size.span },
      'asset.texture.geometry-size',
      `A ${node.kind} size has the wrong exact type.`,
    );
    return null;
  }
  if (!positiveIntegral(values.map((v) => v.value))) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: size.span },
      'asset.geometry-size',
      geometrySizeMessage(node.kind),
    );
    return null;
  }
  const numbers = values.map((v) =>
    readUnitInt(v, { path: node.sourcePath, span: size.span }, diagnostics, seen),
  );
  if (numbers.some((v): v is null => v === null)) return null;
  return freeze({
    surfaceKey: node.surface!.surface.key,
    path: node.sourcePath,
    chart: node.surface!.chart,
    shape: isBox
      ? freeze({
          kind: 'box' as const,
          size: freeze([numbers[0]!, numbers[1]!, numbers[2]!]),
        })
      : freeze({
          kind: 'flat' as const,
          size: freeze([numbers[0]!, numbers[1]!]),
        }),
    span: size.span,
  });
};

const collectExpressionSlotUsage = (
  node: InstantiatedGeometryNode,
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  const sizeProp = (Array.isArray(node.properties) ? node.properties : []).find(
    (p) => p.name === 'size',
  );
  const values = sizeProp ? unitVector(sizeProp.value, 'vec2<unit>') : null;
  if (!sizeProp || values === null) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: node.span },
      'asset.texture.geometry-size',
      'expression_slot requires a vec2<unit> size.',
    );
    return;
  }
  const nums = values.map((v) =>
    readUnitInt(v, { path: node.sourcePath, span: sizeProp.span }, diagnostics, seen),
  );
  if (nums.some((n): n is null => n === null)) return;
  for (const variant of node.expressionVariants ?? []) {
    usages.push({
      surfaceKey: variant.surface.surface.key,
      chart: variant.surface.chart,
      shape: freeze({
        kind: 'flat' as const,
        size: freeze([nums[0]!, nums[1]!]),
      }),
      span: variant.span,
      path: node.sourcePath,
    });
  }
};

const collectBoundSurfaceUsage = (
  node: InstantiatedGeometryNode,
  location: Location,
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  if (node.surface === null || typeof node.surface !== 'object') {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.surface-binding',
      `Every ${node.kind} requires exactly one surface chart binding.`,
    );
    return;
  }
  if (
    typeof node.surface.surface?.key !== 'string' ||
    !node.surface.surface.key ||
    typeof node.surface.chart !== 'string' ||
    !node.surface.chart
  ) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: node.surface.span },
      'asset.texture.surface-binding',
      'Geometry surface bindings require a nominal surface and chart.',
    );
    return;
  }
  const usage = collectSurfaceNodeUsage(node, diagnostics, seen);
  if (usage !== null) usages.push(usage);
};

const visitGeometryUsageNode = (
  node: InstantiatedGeometryNode,
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  const location: Location = { path: node.sourcePath, span: node.span };
  if (node.kind === 'expression_slot') {
    collectExpressionSlotUsage(node, usages, diagnostics, seen);
    return;
  }
  if (SURFACE_NODE_KINDS.has(node.kind)) {
    collectBoundSurfaceUsage(node, location, usages, diagnostics, seen);
    return;
  }
  if (node.surface !== null && node.surface !== undefined) {
    addIssue(
      diagnostics,
      seen,
      { path: node.sourcePath, span: node.surface.span },
      'asset.texture.surface-binding',
      'Only cube and plane nodes may own a surface chart binding.',
    );
  } else if (node.kind !== 'bone' && node.kind !== 'locator' && node.kind !== 'face') {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.geometry-kind',
      'Geometry node kind is not supported by texture lowering.',
    );
  }
};

const walkGeometryUsages = (
  nodes: readonly InstantiatedGeometryNode[],
  usages: CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): boolean => {
  for (const node of nodes) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) return false;
    visitGeometryUsageNode(node, usages, diagnostics, seen);
    if (!Array.isArray(node.children)) {
      addIssue(
        diagnostics,
        seen,
        { path: node.sourcePath, span: node.span },
        'asset.texture.geometry-children',
        'Geometry children must be an array.',
      );
      continue;
    }
    if (node.children.length > 0 && !walkGeometryUsages(node.children, usages, diagnostics, seen))
      return false;
  }
  return true;
};

export const collectGeometryUsages = (
  instances: readonly InstantiatedComponentInstance[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): CollectedUsage[] => {
  const usages: CollectedUsage[] = [];
  for (const instance of [...instances].sort((a, b) => compareText(a.id, b.id))) {
    if (!walkGeometryUsages(instance.geometry, usages, diagnostics, seen)) break;
  }
  return usages;
};
