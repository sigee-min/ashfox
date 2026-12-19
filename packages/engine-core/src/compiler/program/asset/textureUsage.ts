import { compareText } from '@ashfox/internal-contracts';
import { cylinderChartBox } from '../../../model/cylinderLayout';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { geometrySizeMessage, positiveIntegral } from './geometry';
import {
  ASSET_BUDGET,
  type AssetIssue,
  type InstantiatedAssetIr,
  type InstantiatedGeometryNode,
} from './ir';
import {
  readExactScalar,
  type AssetNumberValue,
  type AssetValue,
  type CanonicalBoundary,
} from './value';

// ── Geometry usage collection ────────────────────────────────────────────────────────────────

const TEXTURE_SIZE_BOUNDARY: CanonicalBoundary = {
  minimum: 1,
  maximum: TEXTURE_MAX_RESOLUTION,
  integral: true,
};
const BOX_SHAPE_KINDS = new Set(['cube', 'taper', 'wedge']);
const SURFACE_NODE_KINDS = new Set(['cube', 'plane', 'taper', 'wedge', 'cylinder']);

export interface CollectedUsage {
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

const unitVector = (value: AssetValue, arity: 2 | 3): readonly AssetNumberValue[] | null =>
  value &&
  typeof value === 'object' &&
  value.kind === 'vector' &&
  value.type === (arity === 3 ? 'vec3<unit>' : 'vec2<unit>') &&
  Array.isArray(value.values) &&
  value.values.length === arity &&
  value.values.every((entry) => entry.type === 'unit' && entry.value.unit === 'unit')
    ? value.values
    : null;

const readUnit = (
  value: AssetValue | undefined,
  boundary: CanonicalBoundary,
  invalidMsg: string,
  path: string,
  span: SourceSpan,
  issue: AssetIssue,
): number | null =>
  readExactScalar(
    value,
    'unit',
    boundary,
    span,
    'asset.texture.geometry-size',
    invalidMsg,
    (c, m) => issue(path, span, c, m),
  );

const readUnitSizeVec = (
  values: readonly AssetNumberValue[],
  path: string,
  span: SourceSpan,
  issue: AssetIssue,
): number[] | null => {
  const nums = values.map((v) =>
    readUnit(
      v,
      TEXTURE_SIZE_BOUNDARY,
      'Geometry dimensions require exact unit values.',
      path,
      span,
      issue,
    ),
  );
  return nums.some((n): n is null => n === null) ? null : (nums as number[]);
};

const collectCylinderUsage = (
  node: InstantiatedGeometryNode,
  issue: AssetIssue,
): CollectedUsage | null => {
  const { sourcePath: path, span } = node;
  const props = Array.isArray(node.properties) ? node.properties : [];
  const prop = (name: string) => props.find((p) => p.name === name)?.value;
  const fail = (msg: string) => (issue(path, span, 'asset.texture.geometry-size', msg), null);
  const readDim = (v: AssetValue | undefined, min: number) =>
    readUnit(
      v,
      { minimum: min, maximum: TEXTURE_MAX_RESOLUTION, integral: false },
      'Cylinder dimensions require exact unit values.',
      path,
      span,
      issue,
    );
  const radius = readDim(prop('radius'), 0);
  const height = readDim(prop('height'), 1e-4);
  if (radius === null || height === null) return null;
  const topProp = prop('radius_top');
  const radiusTop = topProp === undefined ? radius : readDim(topProp, 0);
  if (radiusTop === null) return null;
  if (Math.max(radius, radiusTop) <= 0)
    return fail('Cylinder requires at least one positive end radius.');
  const size = cylinderChartBox(radius, radiusTop, height);
  if (size.some((v) => v > TEXTURE_MAX_RESOLUTION))
    return fail(`Cylinder chart box exceeds ${TEXTURE_MAX_RESOLUTION} units.`);
  return {
    surfaceKey: node.surface!.surface.key,
    path,
    chart: node.surface!.chart,
    shape: { kind: 'box', size },
    span,
  };
};

const collectSurfaceNodeUsage = (
  node: InstantiatedGeometryNode,
  issue: AssetIssue,
): CollectedUsage | null => {
  if (node.kind === 'cylinder') return collectCylinderUsage(node, issue);
  const { sourcePath: path, span } = node;
  const fail = (s: SourceSpan, msg: string, code = 'asset.texture.geometry-size') => (
    issue(path, s, code, msg),
    null
  );
  const sizes = (Array.isArray(node.properties) ? node.properties : []).filter(
    (p) => p.name === 'size',
  );
  if (sizes.length !== 1) return fail(span, `A ${node.kind} requires exactly one size property.`);
  const size = sizes[0]!;
  const isBox = BOX_SHAPE_KINDS.has(node.kind);
  const values = unitVector(size.value, isBox ? 3 : 2);
  if (values === null) return fail(size.span, `A ${node.kind} size has the wrong exact type.`);
  if (!positiveIntegral(values.map((v) => v.value)))
    return fail(size.span, geometrySizeMessage(node.kind), 'asset.geometry-size');
  const numbers = readUnitSizeVec(values, path, size.span, issue);
  if (numbers === null) return null;
  return {
    surfaceKey: node.surface!.surface.key,
    path,
    chart: node.surface!.chart,
    shape: isBox
      ? { kind: 'box', size: [numbers[0]!, numbers[1]!, numbers[2]!] }
      : { kind: 'flat', size: [numbers[0]!, numbers[1]!] },
    span: size.span,
  };
};

const walkGeometryUsages = (
  nodes: readonly InstantiatedGeometryNode[],
  usages: CollectedUsage[],
  diagnostics: readonly AssetDiagnostic[],
  issue: AssetIssue,
): boolean => {
  for (const node of nodes) {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) return false;
    if (node.kind === 'expression_slot') {
      const sizeProp = node.properties.find((p) => p.name === 'size');
      const values = sizeProp ? unitVector(sizeProp.value, 2) : null;
      const nums =
        sizeProp && values
          ? readUnitSizeVec(values, node.sourcePath, sizeProp.span, issue)
          : (issue(
              node.sourcePath,
              node.span,
              'asset.texture.geometry-size',
              'expression_slot requires a vec2<unit> size.',
            ),
            null);
      if (nums)
        for (const variant of node.expressionVariants ?? [])
          usages.push({
            surfaceKey: variant.surface.surface.key,
            chart: variant.surface.chart,
            shape: { kind: 'flat', size: [nums[0]!, nums[1]!] },
            span: variant.span,
            path: node.sourcePath,
          });
    } else if (SURFACE_NODE_KINDS.has(node.kind)) {
      if (!node.surface)
        issue(
          node.sourcePath,
          node.span,
          'asset.texture.surface-binding',
          `Every ${node.kind} requires exactly one surface chart binding.`,
        );
      else {
        const usage = collectSurfaceNodeUsage(node, issue);
        if (usage !== null) usages.push(usage);
      }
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
