import { choices } from '@ashfox/internal-contracts';
import type {
  AssetComponentDecl,
  AssetGeometryBlock,
  AssetGeometryProperty,
  AssetGeometrySurfaceBind,
  AssetValueType,
} from '../../../../project/program/asset/contract';
import { geometryKinds, isSlotVariant } from '../../../../project/program/asset/geometryKinds';
import { docsHint } from '../../../../project/source/suggest';
import {
  nullRecord,
  type AssetSymbolKind,
  type TypedComponent,
  type TypedGeometryBlock,
  type TypedGeometryPayload,
  type TypedGeometryStatement,
  type TypedJointBinding,
  type TypedPort,
  type TypedSocketBinding,
} from '../ir';
import {
  checkAssetExpression,
  dottedExprName,
  type AssetExpressionTypeEnvironment,
  type AssetValue,
} from '../value';
import { reportValueDiags, type AssemblyEntry, type LowerScope } from './scope';

interface GeometryCompileContext {
  readonly s: LowerScope;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly surfaceChart: (port: string, chart: string) => boolean;
}

const FACE_DIRECTIONS = new Set(['north', 'south', 'east', 'west', 'up', 'down']);
const CHILD_RULES: Readonly<Record<string, readonly [ReadonlySet<string>, string]>> = {
  bone: [
    new Set(['bone', 'cube', 'plane', 'taper', 'wedge', 'cylinder', 'expression_slot', 'locator']),
    'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.',
  ],
  cube: [new Set(['face']), 'Cubes may contain only direct face children.'],
};
const EMPTY_CHILD_RULE: readonly [ReadonlySet<string>, string] = [
  new Set<string>(),
  'Plane, locator, and face nodes cannot contain geometry children.',
];
const COMPETING_BONE_PROPS = new Set([
  'parent',
  'at',
  'offset',
  'rotate',
  'pivot',
  'visible',
  'scale',
]);
const PORT_KIND: Readonly<Record<TypedPort['domain'], AssetSymbolKind | undefined>> = {
  surface: undefined,
  rig: 'rig-contract',
  socket: 'socket-contract',
};

const compileGeomProperty = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const { fields, role, option } = geometryKinds[stmt.keyword];
  if (prop.name === 'mirror_x') {
    if (role !== 'primitive')
      ctx.s.issue(
        prop.span,
        'asset.invalid-geometry-property',
        'Property "mirror_x" is allowed only on geometric surface primitives.',
      );
    else if (prop.value.kind !== 'name' || !prop.value.value || prop.value.value === stmt.id)
      ctx.s.issue(
        prop.value.span,
        'asset.invalid-mirror-target',
        'mirror_x must name a distinct sibling geometry node identifier.',
      );
    else typed.push({ kind: 'typed-geometry-mirror', targetId: prop.value.value, span: prop.span });
    return false;
  }
  if (option?.name === prop.name) {
    if (prop.value.kind !== 'name' || !option.allowed.includes(prop.value.value))
      ctx.s.issue(
        prop.value.span,
        'asset.invalid-geometry-property',
        `Property "${prop.name}" must be one of ${option.allowed.join(', ')}.`,
        docsHint('model'),
        prop.value.kind === 'name' ? choices(prop.value.value, option.allowed) : undefined,
      );
    else
      typed.push({
        kind: 'typed-geometry-option',
        name: option.name,
        value: prop.value.value,
        span: prop.span,
      });
    return false;
  }
  if (role === 'slot' && isSlotVariant(prop.name)) {
    const val = prop.value;
    const raw = dottedExprName(val)?.split('.') ?? null;
    if (!raw || raw.length !== 2 || !raw[0] || !raw[1])
      return (
        ctx.s.issue(
          val.span,
          'asset.surface-chart-binding',
          `Expression variant "${prop.name}" requires <surface_port>.<chart>.`,
        ),
        false
      );
    if (!ctx.surfaceChart(raw[0], raw[1]))
      return (
        ctx.s.issue(
          val.span,
          'asset.surface-chart-binding',
          `Expression variant "${prop.name}" references unknown surface chart "${raw[0]}.${raw[1]}".`,
        ),
        false
      );
    typed.push({
      kind: 'typed-geometry-expr-variant',
      variant: prop.name,
      surfacePort: raw[0],
      chart: raw[1],
      span: prop.span,
    });
    return true;
  }
  const expected = Object.hasOwn(fields, prop.name) ? fields[prop.name] : undefined;
  if (expected === undefined) {
    const allowed = [
      ...Object.keys(fields),
      ...(role === 'primitive' ? ['mirror_x'] : []),
      ...(option ? [option.name] : []),
    ];
    ctx.s.issue(
      prop.span,
      'asset.invalid-geometry-property',
      `Property "${prop.name}" is not allowed on a ${stmt.keyword}.`,
      docsHint('model'),
      choices(prop.name, allowed),
    );
    return false;
  }
  const res = checkAssetExpression(prop.value, ctx.environment, expected);
  if (res.ok)
    typed.push({
      kind: 'typed-geometry-property',
      name: prop.name,
      type: expected,
      expression: prop.value,
      span: prop.span,
    });
  else reportValueDiags(res.diagnostics, ctx.s.path, ctx.s.context.issue);
  return false;
};

const compileGeomBlock = (
  statement: AssetGeometryBlock,
  ctx: GeometryCompileContext,
): TypedGeometryBlock => {
  const typed: TypedGeometryStatement[] = [];
  const surfaces: AssetGeometrySurfaceBind[] = [];
  const children: AssetGeometryBlock[] = [];
  const names = new Set<string>();
  let variantCount = 0;
  for (const child of statement.statements) {
    if (child.kind === 'geometry-surface-bind') surfaces.push(child);
    else if (child.kind === 'geometry-block') children.push(child);
    else {
      ctx.s.unique(
        names,
        child.name,
        child.span,
        'asset.duplicate-geometry-property',
        `Geometry property "${child.name}" is declared more than once.`,
      );
      if (compileGeomProperty(statement, child, ctx, typed)) variantCount += 1;
    }
  }
  const spec = geometryKinds[statement.keyword];
  if (spec.role === 'slot' && variantCount === 0)
    ctx.s.issue(
      statement.span,
      'asset.missing-geometry-property',
      'expression_slot requires at least one variant = surface.chart assignment.',
    );
  for (const req of spec.required)
    if (!names.has(req))
      ctx.s.issue(
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${req}" property.`,
      );
  const owner = spec.role === 'primitive';
  if (surfaces.length > 0 && !owner)
    ctx.s.issue(
      surfaces[0]!.span,
      'asset.surface-chart-binding',
      `${statement.keyword} cannot own a surface chart binding.`,
    );
  if (owner && surfaces.length !== 1)
    ctx.s.issue(
      statement.span,
      'asset.surface-chart-binding',
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
  for (const sf of surfaces) {
    if (!ctx.surfaceChart(sf.surfacePort, sf.chart))
      ctx.s.issue(
        sf.span,
        'asset.surface-chart-binding',
        'Geometry chart binding must name a chart in a required surface contract.',
      );
    typed.push({
      kind: 'typed-geometry-surface-bind',
      surfacePort: sf.surfacePort,
      chart: sf.chart,
      span: sf.span,
    });
  }
  const [allowed, msg] = CHILD_RULES[statement.keyword] ?? EMPTY_CHILD_RULE;
  const faceNames = new Set<string>();
  for (const child of children) {
    if (!allowed.has(child.keyword)) {
      ctx.s.issue(child.span, 'asset.invalid-geometry-scope', msg);
      continue;
    }
    if (statement.keyword === 'cube') {
      if (!FACE_DIRECTIONS.has(child.id))
        ctx.s.issue(
          child.span,
          'asset.invalid-geometry-face',
          'Cube faces must use a canonical face direction.',
        );
      ctx.s.unique(
        faceNames,
        child.id,
        child.span,
        'asset.duplicate-geometry-face',
        'Cube face directions must be unique.',
      );
    }
    typed.push(compileGeomBlock(child, ctx));
  }
  return {
    kind: 'typed-geometry-block',
    keyword: statement.keyword,
    id: statement.id,
    statements: typed,
    span: statement.span,
  };
};

const walkGeometryHierarchy = (
  s: LowerScope,
  nodes: readonly TypedGeometryStatement[],
  isRoot: boolean,
  bones: Set<string>,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
): void => {
  for (const stmt of nodes) {
    s.context.chargeTree(s.path, stmt.span, 1);
    if (stmt.kind !== 'typed-geometry-block') continue;
    const isBound = stmt.keyword === 'bone' && (boundBones.has(stmt.id) || anchorBone === stmt.id);
    if (isRoot && !isBound)
      s.issue(
        stmt.span,
        'asset.unanchored-geometry',
        'Every geometry root must descend from its placement authority.',
      );
    if (stmt.keyword === 'bone')
      s.unique(
        bones,
        stmt.id,
        stmt.span,
        'asset.duplicate-geometry-bone',
        `Geometry bone "${stmt.id}" is declared more than once.`,
      );
    if (isBound)
      for (const child of stmt.statements)
        if (child.kind === 'typed-geometry-property' && COMPETING_BONE_PROPS.has(child.name))
          s.issue(
            child.span,
            'asset.bound-bone-transform',
            'A geometry bone bound to a semantic joint cannot author a competing transform property.',
          );
    walkGeometryHierarchy(s, stmt.statements, false, bones, boundBones, anchorBone);
  }
};

const buildSocketBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
): readonly TypedSocketBinding[] => {
  const socketBindings: TypedSocketBinding[] = [];
  const endpoints = new Set<string>();
  for (const b of decl.socketBindings) {
    const port = portsById.get(b.port);
    const contract =
      port?.domain === 'socket' ? s.tables.socketContracts[port.type.key] : undefined;
    if (port?.domain !== 'socket' || !contract) {
      s.issue(
        b.span,
        'asset.invalid-socket-binding',
        'A component socket binding must name one declared socket port.',
      );
      continue;
    }
    s.unique(
      endpoints,
      b.port,
      b.span,
      'asset.duplicate-socket-binding',
      `Socket port "${b.port}" is bound more than once.`,
    );
    const frame = s.frame(b.frame, contract.handedness, b.span);
    if (frame)
      socketBindings.push({ port: b.port, geometryBone: b.geometryBone, frame, span: b.span });
  }
  for (const port of ports)
    if (port.domain === 'socket' && !endpoints.has(port.id))
      s.issue(
        decl.span,
        'asset.missing-socket-endpoint',
        `Socket port "${port.id}" requires exactly one geometry endpoint.`,
      );
  return socketBindings;
};

const buildComponentBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
) => {
  const reqRig = ports.filter((p) => p.domain === 'rig' && p.direction === 'requires');
  const reqSocket = ports.filter((p) => p.domain === 'socket' && p.direction === 'requires');
  const rigBound = reqRig.length === 1 && reqSocket.length === 0;
  const socketAnchored = reqRig.length === 0 && reqSocket.length === 1;
  if (!rigBound && !socketAnchored)
    s.issue(
      decl.span,
      'asset.component-placement',
      'A component must be either one-rig-bound or one-required-socket-anchored.',
    );
  const jointBindings: TypedJointBinding[] = [];
  const boundBones = new Set<string>();
  const boundJoints = new Set<string>();
  const rig = reqRig.length === 1 ? s.tables.rigs[reqRig[0]!.type.key] : undefined;
  for (const b of decl.jointBindings) {
    if (!rigBound || !rig) {
      s.issue(
        b.span,
        'asset.component-placement',
        'Only a rig-bound component may bind semantic joints.',
      );
      continue;
    }
    const [port, joint, extra] = b.rigJoint.segments;
    if (extra !== undefined || port !== reqRig[0]?.id || !joint || !rig.joints[joint]) {
      s.issue(
        b.span,
        'asset.invalid-joint-binding',
        'A component joint binding must name its required rig port and a declared semantic joint.',
      );
      continue;
    }
    if (boundBones.has(b.geometryBone) || boundJoints.has(joint))
      s.issue(
        b.span,
        'asset.duplicate-joint-binding',
        'Geometry bones and semantic joints bind at most once per component.',
      );
    boundBones.add(b.geometryBone);
    boundJoints.add(joint);
    jointBindings.push({ geometryBone: b.geometryBone, rigJoint: joint, span: b.span });
  }
  if (rigBound && jointBindings.length === 0)
    s.issue(
      decl.span,
      'asset.component-placement',
      'A rig-bound component requires at least one semantic joint binding.',
    );
  const socketBindings = buildSocketBindings(s, decl, ports, portsById);
  const anchorBone = socketAnchored
    ? (socketBindings.find((b) => b.port === reqSocket[0]?.id)?.geometryBone ?? null)
    : null;
  const authMsg = rigBound
    ? 'Rig-bound socket endpoints must attach to semantic joint-bound geometry bones.'
    : 'Socket-anchored endpoints must share the required socket anchor geometry bone.';
  for (const b of socketBindings)
    if (!(rigBound ? boundBones.has(b.geometryBone) : b.geometryBone === anchorBone))
      s.issue(b.span, 'asset.socket-placement-authority', authMsg);
  return { jointBindings, socketBindings, boundBones, anchorBone };
};

export const buildComponent = (s: LowerScope, entry: AssemblyEntry): TypedComponent => {
  const decl = entry.declaration as AssetComponentDecl;
  const parameters = nullRecord<AssetValueType>();
  const parameterDefaults = nullRecord<AssetValue>();
  for (const p of decl.parameters) {
    if (parameters[p.id] !== undefined)
      s.issue(
        p.span,
        'asset.duplicate-parameter',
        `Component parameter "${p.id}" is declared more than once.`,
      );
    parameters[p.id] = p.type;
    const val = p.defaultValue ? s.eval(p.defaultValue, p.type) : null;
    if (val !== null) parameterDefaults[p.id] = val;
  }
  const ports: TypedPort[] = [];
  const portsById = new Map<string, TypedPort>();
  for (const port of decl.ports) {
    if (portsById.has(port.id))
      s.issue(
        port.span,
        'asset.duplicate-port',
        `Component port "${port.id}" is declared more than once.`,
      );
    const target = s.resolve(port.type, PORT_KIND[port.domain]);
    if (!target) continue;
    if (
      port.domain === 'surface' &&
      target.declaration.kind !== 'surface-contract' &&
      !(target.declaration.kind === 'surface' && target.declaration.contract === null)
    ) {
      s.issue(
        port.span,
        'asset.symbol-kind',
        'Expected a shared contract or a surface with an inferred contract.',
      );
      continue;
    }
    const typed: TypedPort = {
      direction: port.direction,
      domain: port.domain,
      id: port.id,
      type: target.symbol,
      capacity: port.capacity,
      span: port.span,
    };
    ports.push(typed);
    portsById.set(port.id, typed);
  }
  const { jointBindings, socketBindings, boundBones, anchorBone } = buildComponentBindings(
    s,
    decl,
    ports,
    portsById,
  );
  const geomCtx: GeometryCompileContext = {
    s,
    environment: new Map(Object.entries(parameters)),
    surfaceChart: (portId, chart) => {
      const port = portsById.get(portId);
      const c = port?.domain === 'surface' ? s.tables.surfaceContracts[port.type.key] : undefined;
      return port?.direction === 'requires' && c?.charts[chart] !== undefined;
    },
  };
  const statements: TypedGeometryStatement[] = [];
  for (const stmt of decl.geometry.statements) {
    if (stmt.kind === 'geometry-block') statements.push(compileGeomBlock(stmt, geomCtx));
    else
      s.issue(
        stmt.span,
        stmt.kind === 'geometry-surface-bind'
          ? 'asset.surface-chart-binding'
          : 'asset.invalid-geometry-property',
        stmt.kind === 'geometry-surface-bind'
          ? 'A geometry surface binding must belong to a surface primitive.'
          : 'Component geometry cannot contain root-level properties.',
      );
  }
  const geometry: TypedGeometryPayload = {
    kind: 'typed-geometry',
    statements,
    span: decl.geometry.span,
  };
  const geometryBones = new Set<string>();
  walkGeometryHierarchy(s, geometry.statements, true, geometryBones, boundBones, anchorBone);
  for (const [list, label] of [
    [jointBindings, 'Joint binding'],
    [socketBindings, 'Socket endpoint'],
  ] as const)
    for (const b of list)
      if (!geometryBones.has(b.geometryBone))
        s.issue(
          b.span,
          'asset.missing-geometry-bone',
          `${label} names missing geometry bone "${b.geometryBone}".`,
        );
  return {
    symbol: entry.symbol,
    parameters,
    parameterDefaults,
    ports,
    jointBindings,
    socketBindings,
    geometry,
    span: decl.span,
  };
};
