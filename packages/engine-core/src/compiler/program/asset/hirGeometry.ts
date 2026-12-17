import { choices } from '@ashfox/internal-contracts';
import {
  geometryKinds,
  isSlotVariant,
  type GeometryOption,
} from '../../../project/program/asset/geometryKinds';
import { freeze } from '../../../immutable';
import { docsHint } from '../../../project/source/suggest';
import type {
  AssetGeometryBlock,
  AssetGeometryPayload,
  AssetGeometryProperty,
  AssetGeometrySurfaceBind,
} from '../../../project/program/asset/contract';
import type { AssetExpressionTypeEnvironment } from './value/contract';
import { compileHirExpression, type HirIssue } from './hirValues';
import type { TypedGeometryBlock, TypedGeometryPayload, TypedGeometryStatement } from './contract';

interface GeometryCompileContext {
  readonly path: string;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly issue: HirIssue;
  readonly surfaceChart: (port: string, chart: string) => boolean;
}

type GeometryKind = AssetGeometryBlock['keyword'];

const FACE_DIRECTIONS = new Set(['north', 'south', 'east', 'west', 'up', 'down']);
const BONE_CHILDREN = new Set([
  'bone',
  'cube',
  'plane',
  'taper',
  'wedge',
  'cylinder',
  'expression_slot',
  'locator',
]);
const CUBE_CHILDREN = new Set(['face']);
const EMPTY_CHILDREN = new Set<string>();

const childScopeFor = (kind: GeometryKind): readonly [ReadonlySet<string>, string] => {
  if (kind === 'bone') {
    return [
      BONE_CHILDREN,
      'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.',
    ];
  }
  if (kind === 'cube') return [CUBE_CHILDREN, 'Cubes may contain only direct face children.'];
  return [EMPTY_CHILDREN, 'Plane, locator, and face nodes cannot contain geometry children.'];
};

const splitExprSurfaceRef = (
  val: AssetGeometryProperty['value'],
): readonly [string, string] | null => {
  if (val.kind === 'member' && val.object.kind === 'name') return [val.object.value, val.member];
  if (val.kind === 'name' && val.value.includes('.')) {
    const parts = val.value.split('.');
    if (parts.length === 2 && parts[0] && parts[1]) return [parts[0], parts[1]];
  }
  return null;
};

const compileOption = (
  spec: GeometryOption,
  property: AssetGeometryProperty,
  ctx: GeometryCompileContext,
): TypedGeometryStatement | null => {
  const val = property.value;
  if (val.kind !== 'name' || !spec.allowed.includes(val.value)) {
    const suggestion = val.kind === 'name' ? choices(val.value, spec.allowed) : undefined;
    ctx.issue(
      ctx.path,
      val.span,
      'asset.invalid-geometry-property',
      `Property "${property.name}" must be one of ${spec.allowed.join(', ')}.`,
      docsHint('model'),
      suggestion,
    );
    return null;
  }
  return freeze({
    kind: 'typed-geometry-option',
    name: spec.name,
    value: val.value,
    span: property.span,
  });
};

const compileMirror = (
  statement: AssetGeometryBlock,
  property: AssetGeometryProperty,
  ownsSurface: boolean,
  ctx: GeometryCompileContext,
): TypedGeometryStatement | null => {
  if (!ownsSurface) {
    ctx.issue(
      ctx.path,
      property.span,
      'asset.invalid-geometry-property',
      'Property "mirror_x" is allowed only on geometric surface primitives.',
    );
    return null;
  }
  const value = property.value;
  if (value.kind !== 'name' || value.value.length === 0 || value.value === statement.id) {
    ctx.issue(
      ctx.path,
      value.span,
      'asset.invalid-mirror-target',
      'mirror_x must name a distinct sibling geometry node identifier.',
    );
    return null;
  }
  return freeze({ kind: 'typed-geometry-mirror', targetId: value.value, span: property.span });
};

const compileExprVariant = (
  property: AssetGeometryProperty,
  ctx: GeometryCompileContext,
): TypedGeometryStatement | null => {
  const parts = splitExprSurfaceRef(property.value);
  if (parts === null) {
    ctx.issue(
      ctx.path,
      property.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${property.name}" requires <surface_port>.<chart>.`,
    );
    return null;
  }
  const [surfacePort, chart] = parts;
  if (!ctx.surfaceChart(surfacePort, chart)) {
    ctx.issue(
      ctx.path,
      property.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${property.name}" references unknown surface chart "${surfacePort}.${chart}".`,
    );
    return null;
  }
  return freeze({
    kind: 'typed-geometry-expr-variant',
    variant: property.name,
    surfacePort,
    chart,
    span: property.span,
  });
};

const reportUnknownProp = (
  statement: AssetGeometryBlock,
  property: AssetGeometryProperty,
  ctx: GeometryCompileContext,
): void => {
  const { fields, role, option } = geometryKinds[statement.keyword];
  const allowed = [
    ...Object.keys(fields),
    ...(role === 'primitive' ? ['mirror_x'] : []),
    ...(option ? [option.name] : []),
  ];
  ctx.issue(
    ctx.path,
    property.span,
    'asset.invalid-geometry-property',
    `Property "${property.name}" is not allowed on a ${statement.keyword}.`,
    docsHint('model'),
    choices(property.name, allowed),
  );
};

const compilePropertyEntry = (
  statement: AssetGeometryBlock,
  property: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const { fields, role, option } = geometryKinds[statement.keyword];
  if (property.name === 'mirror_x') {
    const mirrored = compileMirror(statement, property, role === 'primitive', ctx);
    if (mirrored !== null) typed.push(mirrored);
    return false;
  }
  if (option?.name === property.name) {
    const opt = compileOption(option, property, ctx);
    if (opt !== null) typed.push(opt);
    return false;
  }
  if (role === 'slot' && isSlotVariant(property.name)) {
    const variant = compileExprVariant(property, ctx);
    if (variant !== null) typed.push(variant);
    return variant !== null;
  }
  const expected = Object.hasOwn(fields, property.name) ? fields[property.name] : undefined;
  if (expected === undefined) {
    reportUnknownProp(statement, property, ctx);
    return false;
  }
  const expression = compileHirExpression(
    property.value,
    expected,
    ctx.environment,
    ctx.path,
    ctx.issue,
  );
  if (expression !== null) {
    typed.push(
      freeze({
        kind: 'typed-geometry-property',
        name: property.name,
        type: expected,
        expression,
        span: property.span,
      }),
    );
  }
  return false;
};

const compileSurfaces = (
  statement: AssetGeometryBlock,
  surfaces: readonly AssetGeometrySurfaceBind[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  const owner = geometryKinds[statement.keyword].role === 'primitive';
  if (surfaces.length > 0 && !owner) {
    ctx.issue(
      ctx.path,
      surfaces[0]!.span,
      'asset.surface-chart-binding',
      `${statement.keyword} cannot own a surface chart binding.`,
    );
  }
  if (owner && surfaces.length !== 1) {
    ctx.issue(
      ctx.path,
      statement.span,
      'asset.surface-chart-binding',
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
  }
  for (const surface of surfaces) {
    if (!ctx.surfaceChart(surface.surfacePort, surface.chart)) {
      ctx.issue(
        ctx.path,
        surface.span,
        'asset.surface-chart-binding',
        'Geometry chart binding must name a chart in a required surface contract.',
      );
    }
    typed.push(
      freeze({
        kind: 'typed-geometry-surface-bind',
        surfacePort: surface.surfacePort,
        chart: surface.chart,
        span: surface.span,
      }),
    );
  }
};

const compileChildren = (
  statement: AssetGeometryBlock,
  children: readonly AssetGeometryBlock[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  const [allowed, message] = childScopeFor(statement.keyword);
  const faceNames = new Set<string>();
  for (const child of children) {
    if (!allowed.has(child.keyword)) {
      ctx.issue(ctx.path, child.span, 'asset.invalid-geometry-scope', message);
      continue;
    }
    if (statement.keyword === 'cube') {
      if (!FACE_DIRECTIONS.has(child.id)) {
        ctx.issue(
          ctx.path,
          child.span,
          'asset.invalid-geometry-face',
          'Cube faces must use a canonical face direction.',
        );
      }
      if (faceNames.has(child.id)) {
        ctx.issue(
          ctx.path,
          child.span,
          'asset.duplicate-geometry-face',
          'Cube face directions must be unique.',
        );
      }
      faceNames.add(child.id);
    }
    typed.push(compileBlock(child, ctx));
  }
};

const compileBlock = (
  statement: AssetGeometryBlock,
  ctx: GeometryCompileContext,
): TypedGeometryBlock => {
  const typed: TypedGeometryStatement[] = [];
  const surfaces: AssetGeometrySurfaceBind[] = [];
  const children: AssetGeometryBlock[] = [];
  const names = new Set<string>();
  let variantCount = 0;
  for (const child of statement.statements) {
    if (child.kind === 'geometry-surface-bind') {
      surfaces.push(child);
      continue;
    }
    if (child.kind === 'geometry-block') {
      children.push(child);
      continue;
    }
    if (names.has(child.name)) {
      ctx.issue(
        ctx.path,
        child.span,
        'asset.duplicate-geometry-property',
        `Geometry property "${child.name}" is declared more than once.`,
      );
    }
    names.add(child.name);
    if (compilePropertyEntry(statement, child, ctx, typed)) variantCount += 1;
  }
  const spec = geometryKinds[statement.keyword];
  if (spec.role === 'slot' && variantCount === 0) {
    ctx.issue(
      ctx.path,
      statement.span,
      'asset.missing-geometry-property',
      'expression_slot requires at least one variant = surface.chart assignment.',
    );
  }
  for (const required of spec.required) {
    if (!names.has(required)) {
      ctx.issue(
        ctx.path,
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${required}" property.`,
      );
    }
  }
  compileSurfaces(statement, surfaces, ctx, typed);
  compileChildren(statement, children, ctx, typed);
  return freeze({
    kind: 'typed-geometry-block',
    keyword: statement.keyword,
    id: statement.id,
    statements: freeze(typed),
    span: statement.span,
  });
};

export const compileGeometryPayload = (
  payload: AssetGeometryPayload,
  context: GeometryCompileContext,
): TypedGeometryPayload => {
  const statements: TypedGeometryStatement[] = [];
  for (const statement of payload.statements) {
    if (statement.kind === 'geometry-block') statements.push(compileBlock(statement, context));
    else if (statement.kind === 'geometry-surface-bind') {
      context.issue(
        context.path,
        statement.span,
        'asset.surface-chart-binding',
        'A geometry surface binding must belong to a surface primitive.',
      );
    } else {
      context.issue(
        context.path,
        statement.span,
        'asset.invalid-geometry-property',
        'Component geometry cannot contain root-level properties.',
      );
    }
  }
  return freeze({ kind: 'typed-geometry', statements: freeze(statements), span: payload.span });
};
