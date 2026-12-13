import { geometryKinds } from '../../../project/program/asset/geometryKinds';
import { freeze } from '../../../immutable';
import type {
  AssetGeometryBlock,
  AssetGeometryPayload,
  AssetGeometryStatement,
  AssetGeometrySurfaceBind,
} from '../../../project/program/asset/contract';
import type { AssetExpressionTypeEnvironment } from './value/contract';
import type { HirIssue } from './hirValues';
import { compileGeometryPropertyEntry } from './hirGeomExtra';
import type {
  TypedGeometryBlock,
  TypedGeometryPayload,
  TypedGeometryStatement,
  TypedGeometrySurfaceBind,
} from './contract';

interface GeometryCompileContext {
  readonly path: string;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly issue: HirIssue;
  readonly surfaceChart: (port: string, chart: string) => boolean;
}

type GeometryKind = AssetGeometryBlock['keyword'];

const faceDirections = new Set(['north', 'south', 'east', 'west', 'up', 'down']);

const propertyStatements = (
  statement: AssetGeometryBlock,
): readonly Extract<AssetGeometryStatement, { readonly kind: 'geometry-property' }>[] =>
  statement.statements.filter(
    (
      child,
    ): child is Extract<
      AssetGeometryStatement,
      {
        readonly kind: 'geometry-property';
      }
    > => child.kind === 'geometry-property',
  );

const compileSurface = (
  statement: AssetGeometrySurfaceBind,
  context: GeometryCompileContext,
): TypedGeometrySurfaceBind => {
  if (!context.surfaceChart(statement.surfacePort, statement.chart)) {
    context.issue(
      context.path,
      statement.span,
      'asset.surface-chart-binding',
      'Geometry chart binding must name a chart in a required surface contract.',
    );
  }
  return freeze({
    kind: 'typed-geometry-surface-bind',
    surfacePort: statement.surfacePort,
    chart: statement.chart,
    span: statement.span,
  });
};

interface ChildScope {
  readonly kinds: ReadonlySet<string>;
  readonly message: string;
}

const leafScope: ChildScope = Object.freeze({
  kinds: new Set<string>(),
  message: 'Plane, locator, and face nodes cannot contain geometry children.',
});

const childScopes: Readonly<Record<GeometryKind, ChildScope>> = Object.freeze({
  bone: {
    kinds: new Set([
      'bone',
      'cube',
      'plane',
      'taper',
      'wedge',
      'cylinder',
      'expression_slot',
      'locator',
    ]),
    message:
      'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.',
  },
  cube: { kinds: new Set(['face']), message: 'Cubes may contain only direct face children.' },
  plane: leafScope,
  taper: leafScope,
  wedge: leafScope,
  cylinder: leafScope,
  expression_slot: leafScope,
  locator: leafScope,
  face: leafScope,
});

/** Compiles schema-checked properties into `typed`; returns every declared property name. */
const compileProperties = (
  statement: AssetGeometryBlock,
  context: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): ReadonlySet<string> => {
  const names = new Set<string>();
  let variantCount = 0;
  for (const property of propertyStatements(statement)) {
    if (names.has(property.name)) {
      context.issue(
        context.path,
        property.span,
        'asset.duplicate-geometry-property',
        `Geometry property "${property.name}" is declared more than once.`,
      );
    }
    names.add(property.name);
    if (compileGeometryPropertyEntry(statement, property, context, typed)) {
      variantCount += 1;
    }
  }
  if (geometryKinds[statement.keyword].role === 'slot' && variantCount === 0) {
    context.issue(
      context.path,
      statement.span,
      'asset.missing-geometry-property',
      'expression_slot requires at least one variant = surface.chart assignment.',
    );
  }
  return names;
};

const checkRequiredProperties = (
  statement: AssetGeometryBlock,
  names: ReadonlySet<string>,
  context: GeometryCompileContext,
): void => {
  for (const required of geometryKinds[statement.keyword].required) {
    if (!names.has(required))
      context.issue(
        context.path,
        statement.span,
        'asset.missing-geometry-property',
        'A ' + statement.keyword + ' requires an explicit "' + required + '" property.',
      );
  }
};

const compileSurfaces = (
  statement: AssetGeometryBlock,
  context: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  const surfaces = statement.statements.filter(
    (child): child is AssetGeometrySurfaceBind => child.kind === 'geometry-surface-bind',
  );
  const owner = geometryKinds[statement.keyword].role === 'primitive';
  if (surfaces.length > 0 && !owner) {
    context.issue(
      context.path,
      surfaces[0]!.span,
      'asset.surface-chart-binding',
      `${statement.keyword} cannot own a surface chart binding.`,
    );
  }
  if (owner && surfaces.length !== 1) {
    context.issue(
      context.path,
      statement.span,
      'asset.surface-chart-binding',
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
  }
  for (const surface of surfaces) typed.push(compileSurface(surface, context));
};

const checkCubeFace = (
  face: AssetGeometryBlock,
  faceNames: Set<string>,
  context: GeometryCompileContext,
): void => {
  if (!faceDirections.has(face.id))
    context.issue(
      context.path,
      face.span,
      'asset.invalid-geometry-face',
      'Cube faces must use a canonical face direction.',
    );
  if (faceNames.has(face.id))
    context.issue(
      context.path,
      face.span,
      'asset.duplicate-geometry-face',
      'Cube face directions must be unique.',
    );
  faceNames.add(face.id);
};

const compileChildren = (
  statement: AssetGeometryBlock,
  context: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  const scope = childScopes[statement.keyword];
  const faceNames = new Set<string>();
  for (const child of statement.statements) {
    if (child.kind !== 'geometry-block') continue;
    if (!scope.kinds.has(child.keyword)) {
      context.issue(context.path, child.span, 'asset.invalid-geometry-scope', scope.message);
      continue;
    }
    if (statement.keyword === 'cube') checkCubeFace(child, faceNames, context);
    typed.push(compileBlock(child, context));
  }
};

const compileBlock = (
  statement: AssetGeometryBlock,
  context: GeometryCompileContext,
): TypedGeometryBlock => {
  const typed: TypedGeometryStatement[] = [];
  const names = compileProperties(statement, context, typed);
  checkRequiredProperties(statement, names, context);
  compileSurfaces(statement, context, typed);
  compileChildren(statement, context, typed);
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
    else if (statement.kind === 'geometry-surface-bind')
      context.issue(
        context.path,
        statement.span,
        'asset.surface-chart-binding',
        'A geometry surface binding must belong to a surface primitive.',
      );
    else
      context.issue(
        context.path,
        statement.span,
        'asset.invalid-geometry-property',
        'Component geometry cannot contain root-level properties.',
      );
  }
  return freeze({ kind: 'typed-geometry', statements: freeze(statements), span: payload.span });
};
