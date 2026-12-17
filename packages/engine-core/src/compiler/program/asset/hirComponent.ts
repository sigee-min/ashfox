import { choices } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type {
  AssetComponentDecl,
  AssetGeometryBlock,
  AssetGeometryProperty,
  AssetGeometrySurfaceBind,
  AssetValueType,
} from '../../../project/program/asset/contract';
import {
  geometryKinds,
  isSlotVariant,
  type GeometryOption,
} from '../../../project/program/asset/geometryKinds';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import { docsHint } from '../../../project/source/suggest';
import {
  compileAndEvaluateHirExpression,
  compileHirExpression,
  nullRecord,
  type AssemblyContext,
  type AssemblyEntry,
  type AssemblyState,
  type AssetSymbolKind,
  type HirIssue,
  type TypedComponent,
  type TypedGeometryBlock,
  type TypedGeometryPayload,
  type TypedGeometryStatement,
  type TypedJointBinding,
  type TypedPort,
  type TypedRigContract,
  type TypedSocketBinding,
  type TypedSocketContract,
  type TypedSurfaceContract,
} from './ir';
import { type AssetExpressionTypeEnvironment, type AssetValue } from './value';

import { buildTypedFrame } from './hirRig';

// ── Component geometry compilation & component builder ───────────────────────────────────────

interface GeometryCompileContext {
  readonly path: string;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly issue: HirIssue;
  readonly surfaceChart: (port: string, chart: string) => boolean;
}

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
const COMPETING_BONE_PROPS = new Set([
  'parent',
  'at',
  'offset',
  'rotate',
  'pivot',
  'visible',
  'scale',
]);

const compileGeomOption = (
  spec: GeometryOption,
  property: AssetGeometryProperty,
  ctx: GeometryCompileContext,
): TypedGeometryStatement | null => {
  const val = property.value;
  if (val.kind !== 'name' || !spec.allowed.includes(val.value)) {
    ctx.issue(
      ctx.path,
      val.span,
      'asset.invalid-geometry-property',
      `Property "${property.name}" must be one of ${spec.allowed.join(', ')}.`,
      docsHint('model'),
      val.kind === 'name' ? choices(val.value, spec.allowed) : undefined,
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

const parseSlotVariantParts = (val: ProgramExpr): readonly [string, string] | null => {
  if (val.kind === 'member' && val.object.kind === 'name') return [val.object.value, val.member];
  if (val.kind !== 'name' || !val.value.includes('.')) return null;
  const segs = val.value.split('.');
  return segs.length === 2 && segs[0] && segs[1] ? [segs[0], segs[1]] : null;
};

const compileMirrorProperty = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  role: string,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  if (role !== 'primitive') {
    ctx.issue(
      ctx.path,
      prop.span,
      'asset.invalid-geometry-property',
      'Property "mirror_x" is allowed only on geometric surface primitives.',
    );
    return;
  }
  if (prop.value.kind !== 'name' || !prop.value.value || prop.value.value === stmt.id) {
    ctx.issue(
      ctx.path,
      prop.value.span,
      'asset.invalid-mirror-target',
      'mirror_x must name a distinct sibling geometry node identifier.',
    );
    return;
  }
  typed.push(
    freeze({
      kind: 'typed-geometry-mirror',
      targetId: prop.value.value,
      span: prop.span,
    }),
  );
};

const compileSlotVariant = (
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const parts = parseSlotVariantParts(prop.value);
  if (parts === null) {
    ctx.issue(
      ctx.path,
      prop.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${prop.name}" requires <surface_port>.<chart>.`,
    );
    return false;
  }
  if (!ctx.surfaceChart(parts[0], parts[1])) {
    ctx.issue(
      ctx.path,
      prop.value.span,
      'asset.surface-chart-binding',
      `Expression variant "${prop.name}" references unknown surface chart "${parts[0]}.${parts[1]}".`,
    );
    return false;
  }
  typed.push(
    freeze({
      kind: 'typed-geometry-expr-variant',
      variant: prop.name,
      surfacePort: parts[0],
      chart: parts[1],
      span: prop.span,
    }),
  );
  return true;
};

const compileGeomProperty = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): boolean => {
  const { fields, role, option } = geometryKinds[stmt.keyword];
  if (prop.name === 'mirror_x') {
    compileMirrorProperty(stmt, prop, role, ctx, typed);
    return false;
  }
  if (option?.name === prop.name) {
    const opt = compileGeomOption(option, prop, ctx);
    if (opt !== null) typed.push(opt);
    return false;
  }
  if (role === 'slot' && isSlotVariant(prop.name)) return compileSlotVariant(prop, ctx, typed);
  const expected = Object.hasOwn(fields, prop.name) ? fields[prop.name] : undefined;
  if (expected === undefined) {
    const allowed = [
      ...Object.keys(fields),
      ...(role === 'primitive' ? ['mirror_x'] : []),
      ...(option ? [option.name] : []),
    ];
    ctx.issue(
      ctx.path,
      prop.span,
      'asset.invalid-geometry-property',
      `Property "${prop.name}" is not allowed on a ${stmt.keyword}.`,
      docsHint('model'),
      choices(prop.name, allowed),
    );
    return false;
  }
  const expression = compileHirExpression(
    prop.value,
    expected,
    ctx.environment,
    ctx.path,
    ctx.issue,
  );
  if (expression !== null)
    typed.push(
      freeze({
        kind: 'typed-geometry-property',
        name: prop.name,
        type: expected,
        expression,
        span: prop.span,
      }),
    );
  return false;
};

const compileGeomSurfaces = (
  statement: AssetGeometryBlock,
  owner: boolean,
  surfaces: readonly AssetGeometrySurfaceBind[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  if (surfaces.length > 0 && !owner)
    ctx.issue(
      ctx.path,
      surfaces[0]!.span,
      'asset.surface-chart-binding',
      `${statement.keyword} cannot own a surface chart binding.`,
    );
  if (owner && surfaces.length !== 1)
    ctx.issue(
      ctx.path,
      statement.span,
      'asset.surface-chart-binding',
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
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

const compileGeomChildren = (
  statement: AssetGeometryBlock,
  children: readonly AssetGeometryBlock[],
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  const [allowed, msg] =
    statement.keyword === 'bone'
      ? [
          BONE_CHILDREN,
          'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.',
        ]
      : statement.keyword === 'cube'
        ? [CUBE_CHILDREN, 'Cubes may contain only direct face children.']
        : [EMPTY_CHILDREN, 'Plane, locator, and face nodes cannot contain geometry children.'];
  const faceNames = new Set<string>();
  for (const child of children) {
    if (!allowed.has(child.keyword)) {
      ctx.issue(ctx.path, child.span, 'asset.invalid-geometry-scope', msg);
      continue;
    }
    if (statement.keyword === 'cube') {
      if (!FACE_DIRECTIONS.has(child.id))
        ctx.issue(
          ctx.path,
          child.span,
          'asset.invalid-geometry-face',
          'Cube faces must use a canonical face direction.',
        );
      if (faceNames.has(child.id))
        ctx.issue(
          ctx.path,
          child.span,
          'asset.duplicate-geometry-face',
          'Cube face directions must be unique.',
        );
      faceNames.add(child.id);
    }
    typed.push(compileGeomBlock(child, ctx));
  }
};

const validateGeomRequired = (
  statement: AssetGeometryBlock,
  names: ReadonlySet<string>,
  variantCount: number,
  ctx: GeometryCompileContext,
): void => {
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
    if (!names.has(required))
      ctx.issue(
        ctx.path,
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${required}" property.`,
      );
  }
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
      if (names.has(child.name))
        ctx.issue(
          ctx.path,
          child.span,
          'asset.duplicate-geometry-property',
          `Geometry property "${child.name}" is declared more than once.`,
        );
      names.add(child.name);
      if (compileGeomProperty(statement, child, ctx, typed)) variantCount += 1;
    }
  }
  validateGeomRequired(statement, names, variantCount, ctx);
  compileGeomSurfaces(
    statement,
    geometryKinds[statement.keyword].role === 'primitive',
    surfaces,
    ctx,
    typed,
  );
  compileGeomChildren(statement, children, ctx, typed);
  return freeze({
    kind: 'typed-geometry-block',
    keyword: statement.keyword,
    id: statement.id,
    statements: freeze(typed),
    span: statement.span,
  });
};

const checkBoundBoneProps = (
  stmt: TypedGeometryBlock,
  path: string,
  context: AssemblyContext,
): void => {
  for (const child of stmt.statements) {
    if (child.kind === 'typed-geometry-property' && COMPETING_BONE_PROPS.has(child.name)) {
      context.issue(
        path,
        child.span,
        'asset.bound-bone-transform',
        'A geometry bone bound to a semantic joint cannot author a competing transform property.',
      );
    }
  }
};

const walkGeometryHierarchy = (
  nodes: readonly TypedGeometryStatement[],
  isRoot: boolean,
  bones: Set<string>,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
  path: string,
  context: AssemblyContext,
): void => {
  for (const stmt of nodes) {
    context.chargeTree(path, stmt.span, 1);
    if (stmt.kind !== 'typed-geometry-block') continue;
    const semantic = stmt.keyword === 'bone';
    const isBound = semantic && (boundBones.has(stmt.id) || anchorBone === stmt.id);
    if (isRoot && !isBound)
      context.issue(
        path,
        stmt.span,
        'asset.unanchored-geometry',
        'Every geometry root must descend from its placement authority.',
      );
    if (semantic) {
      if (bones.has(stmt.id))
        context.issue(
          path,
          stmt.span,
          'asset.duplicate-geometry-bone',
          'Geometry bone "' + stmt.id + '" is declared more than once.',
        );
      bones.add(stmt.id);
    }
    if (isBound) checkBoundBoneProps(stmt, path, context);
    walkGeometryHierarchy(stmt.statements, false, bones, boundBones, anchorBone, path, context);
  }
};

const buildComponentPorts = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
) => {
  const ports: TypedPort[] = [];
  const portsById = new Map<string, TypedPort>();
  for (const port of decl.ports) {
    if (portsById.has(port.id))
      context.issue(
        state.path,
        port.span,
        'asset.duplicate-port',
        `Component port "${port.id}" is declared more than once.`,
      );
    const expectedKind: AssetSymbolKind | undefined =
      port.domain === 'surface'
        ? undefined
        : port.domain === 'rig'
          ? 'rig-contract'
          : 'socket-contract';
    const target = context.resolve(state, port.type, expectedKind);
    if (
      port.domain === 'surface' &&
      target &&
      target.declaration.kind !== 'surface-contract' &&
      !(target.declaration.kind === 'surface' && target.declaration.contract === null)
    ) {
      context.issue(
        state.path,
        port.span,
        'asset.symbol-kind',
        'Expected a shared contract or a surface with an inferred contract.',
      );
      continue;
    }
    if (target === null) continue;
    const typed = freeze({
      direction: port.direction,
      domain: port.domain,
      id: port.id,
      type: target.symbol,
      capacity: port.capacity,
      span: port.span,
    });
    ports.push(typed);
    portsById.set(port.id, typed);
  }
  return { ports: freeze(ports), portsById };
};

const buildJointBindings = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
  rigBound: boolean,
  requiredRig: readonly TypedPort[],
  rigs: Readonly<Record<string, TypedRigContract>>,
) => {
  const jointBindings: TypedJointBinding[] = [];
  const boundBones = new Set<string>();
  const boundJoints = new Set<string>();
  const rig = requiredRig.length === 1 ? rigs[requiredRig[0]!.type.key] : undefined;
  for (const b of decl.jointBindings) {
    if (!rigBound || rig === undefined) {
      context.issue(
        state.path,
        b.span,
        'asset.component-placement',
        'Only a rig-bound component may bind semantic joints.',
      );
      continue;
    }
    const [port, joint, extra] = b.rigJoint.segments;
    if (
      extra !== undefined ||
      port !== requiredRig[0]?.id ||
      joint === undefined ||
      rig.joints[joint] === undefined
    ) {
      context.issue(
        state.path,
        b.span,
        'asset.invalid-joint-binding',
        'A component joint binding must name its required rig port and a declared semantic joint.',
      );
      continue;
    }
    if (boundBones.has(b.geometryBone) || boundJoints.has(joint)) {
      context.issue(
        state.path,
        b.span,
        'asset.duplicate-joint-binding',
        'Geometry bones and semantic joints bind at most once per component.',
      );
    }
    boundBones.add(b.geometryBone);
    boundJoints.add(joint);
    jointBindings.push(freeze({ geometryBone: b.geometryBone, rigJoint: joint, span: b.span }));
  }
  if (rigBound && jointBindings.length === 0) {
    context.issue(
      state.path,
      decl.span,
      'asset.component-placement',
      'A rig-bound component requires at least one semantic joint binding.',
    );
  }
  return { jointBindings: freeze(jointBindings), boundBones };
};

const buildSocketBindings = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
) => {
  const socketBindings: TypedSocketBinding[] = [];
  const socketEndpoints = new Set<string>();
  for (const b of decl.socketBindings) {
    const port = portsById.get(b.port);
    const contract = port?.domain === 'socket' ? socketContracts[port.type.key] : undefined;
    if (port?.domain !== 'socket' || contract === undefined) {
      context.issue(
        state.path,
        b.span,
        'asset.invalid-socket-binding',
        'A component socket binding must name one declared socket port.',
      );
      continue;
    }
    if (socketEndpoints.has(b.port))
      context.issue(
        state.path,
        b.span,
        'asset.duplicate-socket-binding',
        `Socket port "${b.port}" is bound more than once.`,
      );
    socketEndpoints.add(b.port);
    const frame = buildTypedFrame(
      state.path,
      b.frame,
      null,
      contract.handedness === 'left',
      b.span,
      contract.handedness,
      context.issue,
    );
    if (frame !== null)
      socketBindings.push(
        freeze({
          port: b.port,
          geometryBone: b.geometryBone,
          frame,
          span: b.span,
        }),
      );
  }
  for (const port of ports) {
    if (port.domain === 'socket' && !socketEndpoints.has(port.id)) {
      context.issue(
        state.path,
        decl.span,
        'asset.missing-socket-endpoint',
        `Socket port "${port.id}" requires exactly one geometry endpoint.`,
      );
    }
  }
  return freeze(socketBindings);
};

const validateSocketPlacement = (
  context: AssemblyContext,
  state: AssemblyState,
  rigBound: boolean,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
  socketBindings: readonly TypedSocketBinding[],
): void => {
  const msg = rigBound
    ? 'Rig-bound socket endpoints must attach to semantic joint-bound geometry bones.'
    : 'Socket-anchored endpoints must share the required socket anchor geometry bone.';
  for (const b of socketBindings) {
    const valid = rigBound ? boundBones.has(b.geometryBone) : b.geometryBone === anchorBone;
    if (!valid) context.issue(state.path, b.span, 'asset.socket-placement-authority', msg);
  }
};

const buildComponentBindings = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
  rigs: Readonly<Record<string, TypedRigContract>>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
) => {
  const requiredRig = ports.filter((p) => p.domain === 'rig' && p.direction === 'requires');
  const requiredSocket = ports.filter((p) => p.domain === 'socket' && p.direction === 'requires');
  const rigBound = requiredRig.length === 1 && requiredSocket.length === 0;
  const socketAnchored = requiredRig.length === 0 && requiredSocket.length === 1;
  if (!rigBound && !socketAnchored) {
    context.issue(
      state.path,
      decl.span,
      'asset.component-placement',
      'A component must be either one-rig-bound or one-required-socket-anchored.',
    );
  }
  const { jointBindings, boundBones } = buildJointBindings(
    context,
    state,
    decl,
    rigBound,
    requiredRig,
    rigs,
  );
  const socketBindings = buildSocketBindings(
    context,
    state,
    decl,
    ports,
    portsById,
    socketContracts,
  );
  const anchorBone = socketAnchored
    ? (socketBindings.find((b) => b.port === requiredSocket[0]?.id)?.geometryBone ?? null)
    : null;
  validateSocketPlacement(context, state, rigBound, boundBones, anchorBone, socketBindings);
  return { jointBindings, socketBindings, boundBones, anchorBone };
};

const buildComponentParameters = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
) => {
  const parameters = nullRecord<AssetValueType>();
  const parameterDefaults = nullRecord<AssetValue>();
  for (const p of decl.parameters) {
    if (parameters[p.id] !== undefined)
      context.issue(
        state.path,
        p.span,
        'asset.duplicate-parameter',
        `Component parameter "${p.id}" is declared more than once.`,
      );
    parameters[p.id] = p.type;
    if (p.defaultValue) {
      const evaluated = compileAndEvaluateHirExpression(
        p.defaultValue,
        p.type,
        new Map(),
        new Map(),
        state.path,
        context.issue,
      );
      if (evaluated !== null) parameterDefaults[p.id] = evaluated;
    }
  }
  return { parameters, parameterDefaults };
};

const compileComponentGeometry = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetComponentDecl,
  geomCtx: GeometryCompileContext,
): TypedGeometryPayload => {
  const payloadStmts: TypedGeometryStatement[] = [];
  for (const stmt of decl.geometry.statements) {
    if (stmt.kind === 'geometry-block') payloadStmts.push(compileGeomBlock(stmt, geomCtx));
    else if (stmt.kind === 'geometry-surface-bind')
      context.issue(
        state.path,
        stmt.span,
        'asset.surface-chart-binding',
        'A geometry surface binding must belong to a surface primitive.',
      );
    else
      context.issue(
        state.path,
        stmt.span,
        'asset.invalid-geometry-property',
        'Component geometry cannot contain root-level properties.',
      );
  }
  return freeze({
    kind: 'typed-geometry',
    statements: freeze(payloadStmts),
    span: decl.geometry.span,
  });
};

export const buildComponent = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
  surfaceContracts: Readonly<Record<string, TypedSurfaceContract>>,
): TypedComponent => {
  const decl = entry.declaration as AssetComponentDecl;
  const { parameters, parameterDefaults } = buildComponentParameters(context, state, decl);
  const { ports, portsById } = buildComponentPorts(context, state, decl);
  const { jointBindings, socketBindings, boundBones, anchorBone } = buildComponentBindings(
    context,
    state,
    decl,
    ports,
    portsById,
    rigs,
    socketContracts,
  );
  const geomCtx: GeometryCompileContext = {
    path: state.path,
    environment: new Map(Object.entries(parameters)),
    issue: context.issue,
    surfaceChart: (portId: string, chart: string): boolean => {
      const port = portsById.get(portId);
      const contract = port?.domain === 'surface' ? surfaceContracts[port.type.key] : undefined;
      return port?.direction === 'requires' && contract?.charts[chart] !== undefined;
    },
  };
  const geometry = compileComponentGeometry(context, state, decl, geomCtx);
  const geometryBones = new Set<string>();
  walkGeometryHierarchy(
    geometry.statements,
    true,
    geometryBones,
    boundBones,
    anchorBone,
    state.path,
    context,
  );
  for (const b of jointBindings) {
    if (!geometryBones.has(b.geometryBone))
      context.issue(
        state.path,
        b.span,
        'asset.missing-geometry-bone',
        `Joint binding names missing geometry bone "${b.geometryBone}".`,
      );
  }
  for (const b of socketBindings) {
    if (!geometryBones.has(b.geometryBone))
      context.issue(
        state.path,
        b.span,
        'asset.missing-geometry-bone',
        `Socket endpoint names missing geometry bone "${b.geometryBone}".`,
      );
  }
  return freeze({
    symbol: entry.symbol,
    parameters: freeze(parameters),
    parameterDefaults: freeze(parameterDefaults),
    ports,
    jointBindings,
    socketBindings,
    geometry,
    span: decl.span,
  });
};
