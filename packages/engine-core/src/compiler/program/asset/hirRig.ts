import { type JointLimits } from '../../../animation/contract';
import { freeze } from '../../../immutable';
import { jointBinding } from '../../../model/joint';
import type {
  AssetFrameDecl,
  AssetRigContractDecl,
  AssetSkeletonDecl,
  AssetSocketContractDecl,
  AssetValueType,
} from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  compileAndEvaluateHirExpression,
  compileHirExpression,
  evaluateHirExpression,
  exactUnitVector,
  exactZeroUnitVector,
  nullRecord,
  type AssemblyContext,
  type AssemblyEntry,
  type AssemblyState,
  type HirIssue,
  type TypedFrame,
  type TypedRigAnchor,
  type TypedRigChain,
  type TypedRigContract,
  type TypedRigIkLimb,
  type TypedRigSocket,
  type TypedSkeleton,
  type TypedSocketContract,
} from './ir';
import {
  identityTypedFrame,
  isAssetExactFrame,
  type AssetExactFrame,
  type AssetExactUnitVector,
  type AssetSignedAxis,
  type AssetSignedCoordinate,
} from './frame';
import { type AssetValue } from './value';

// ── Typed frames ─────────────────────────────────────────────────────────────────────────────

const toSignedCoord = (val: AssetValue | null): AssetSignedCoordinate | null => {
  if (val?.kind !== 'number' || val.type !== 'integer' || val.value.denominator !== 1n) return null;
  if (val.value.numerator === -1n) return -1;
  if (val.value.numerator === 0n) return 0;
  return val.value.numerator === 1n ? 1 : null;
};

const readFrameAxis = (
  expr: ProgramExpr | undefined,
  path: string,
  ownerSpan: SourceSpan,
  issue: HirIssue,
): AssetSignedAxis | null => {
  if (expr === undefined || expr.kind !== 'vector' || expr.values.length !== 3) {
    issue(
      path,
      expr?.span ?? ownerSpan,
      'asset.invalid-frame',
      'Frame axes require exact three-component signed integer vectors.',
    );
    return null;
  }
  const values: AssetSignedCoordinate[] = [];
  for (const comp of expr.values) {
    const typed = compileHirExpression(comp, 'integer', new Map(), path, issue);
    const coord = toSignedCoord(
      typed === null ? null : evaluateHirExpression(typed, new Map(), path, issue),
    );
    if (coord === null)
      issue(
        path,
        comp.span,
        'asset.invalid-frame',
        'Frame axes require exact coordinates from -1, 0, or 1.',
      );
    else values.push(coord);
  }
  return values.length === 3
    ? (freeze([values[0]!, values[1]!, values[2]!]) as AssetSignedAxis)
    : null;
};

const readFrameOrigin = (
  expr: ProgramExpr | undefined,
  path: string,
  issue: HirIssue,
): AssetExactUnitVector | null => {
  if (expr === undefined) return exactZeroUnitVector();
  const typed = compileHirExpression(expr, 'vec3<unit>', new Map(), path, issue);
  const val = typed === null ? null : evaluateHirExpression(typed, new Map(), path, issue);
  if (val === null) return null;
  const vec = exactUnitVector(val);
  if (vec === null)
    issue(path, expr.span, 'asset.invalid-frame', 'Frame origin requires an exact vec3<unit>.');
  return vec;
};

const readFramePropertyMap = (declaration: AssetFrameDecl, path: string, issue: HirIssue) => {
  const properties = new Map<string, AssetFrameDecl['properties'][number]>();
  for (const prop of declaration.properties) {
    if (properties.has(prop.name)) {
      issue(
        path,
        prop.span,
        'asset.duplicate-frame-field',
        'Frame field "' + prop.name + '" is declared more than once.',
      );
    } else properties.set(prop.name, prop);
    if (
      prop.name !== 'at' &&
      prop.name !== 'x_axis' &&
      prop.name !== 'y_axis' &&
      prop.name !== 'z_axis'
    ) {
      issue(
        path,
        prop.span,
        'asset.invalid-frame',
        'Frames only accept at, x_axis, y_axis, and z_axis fields.',
      );
    }
  }
  return properties;
};

export const buildTypedFrame = (
  path: string,
  declaration: AssetFrameDecl | null,
  explicitOrigin: ProgramExpr | null,
  required: boolean,
  ownerSpan: SourceSpan,
  handedness: 'right' | 'left',
  issue: HirIssue,
): TypedFrame | null => {
  if (declaration === null) {
    if (required) {
      issue(path, ownerSpan, 'asset.missing-frame', 'This declaration requires an explicit frame.');
      return null;
    }
    if (explicitOrigin === null) return identityTypedFrame();
    const o = readFrameOrigin(explicitOrigin, path, issue);
    return o === null ? null : freeze({ ...identityTypedFrame(), origin: o });
  }
  const properties = readFramePropertyMap(declaration, path, issue);
  if (explicitOrigin !== null && properties.has('at')) {
    issue(
      path,
      properties.get('at')!.span,
      'asset.duplicate-frame-origin',
      'A frame cannot combine a separate origin with a frame origin.',
    );
    return null;
  }
  const x = readFrameAxis(properties.get('x_axis')?.value, path, declaration.span, issue);
  const y = readFrameAxis(properties.get('y_axis')?.value, path, declaration.span, issue);
  const z = readFrameAxis(properties.get('z_axis')?.value, path, declaration.span, issue);
  const o = readFrameOrigin(explicitOrigin ?? properties.get('at')?.value, path, issue);
  if (x === null || y === null || z === null || o === null) return null;
  const frame: AssetExactFrame = freeze({
    origin: o,
    xAxis: x,
    yAxis: y,
    zAxis: z,
    determinant: handedness === 'right' ? 1 : -1,
  });
  if (!isAssetExactFrame(frame)) {
    issue(
      path,
      declaration.span,
      'asset.invalid-frame',
      'Frame axes must be signed orthonormal axes with the declared handedness.',
    );
    return null;
  }
  return frame;
};

// ── Socket contracts, rig contracts & skeletons ──────────────────────────────────────────────

export const buildSocketContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
): TypedSocketContract | null => {
  const decl = entry.declaration as AssetSocketContractDecl;
  const frame = buildTypedFrame(
    state.path,
    decl.frame,
    null,
    decl.handedness === 'left',
    decl.span,
    decl.handedness,
    context.issue,
  );
  if (frame === null) return null;
  if (frame.origin.some((v) => v.numerator !== 0n)) {
    context.issue(
      state.path,
      decl.frame?.span ?? decl.span,
      'asset.socket-contract-origin',
      'Socket contract frames must have an exact zero origin.',
    );
    return null;
  }
  return freeze({
    symbol: entry.symbol,
    handedness: decl.handedness,
    frame,
    span: decl.span,
  });
};

const evalRigScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  type: AssetValueType,
): number | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    type,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return val?.kind === 'number'
    ? Number(val.value.numerator) / Number(val.value.denominator)
    : null;
};

const evalRigVec3 = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  expectedType: Extract<AssetValueType, 'vec3<unit>' | 'vec3<ratio>'>,
): readonly [number, number, number] | undefined => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  if (val?.kind !== 'vector' || val.values.length !== 3) return undefined;
  return freeze([
    Number(val.values[0]!.value.numerator) / Number(val.values[0]!.value.denominator),
    Number(val.values[1]!.value.numerator) / Number(val.values[1]!.value.denominator),
    Number(val.values[2]!.value.numerator) / Number(val.values[2]!.value.denominator),
  ] as const);
};

const readLimitRange = (
  context: AssemblyContext,
  state: AssemblyState,
  range: readonly [ProgramExpr, ProgramExpr] | null,
): readonly [number, number] | undefined => {
  if (range === null) return undefined;
  const min = evalRigScalar(context, state, range[0], 'degree');
  const max = evalRigScalar(context, state, range[1], 'degree');
  if (min === null || max === null) return undefined;
  if (min > max) {
    context.issue(
      state.path,
      range[0].span,
      'asset.invalid-property',
      'Joint limit minimum must not exceed maximum.',
    );
    return undefined;
  }
  return freeze([min, max] as const);
};

const readLocalJointRef = (
  context: AssemblyContext,
  state: AssemblyState,
  ref: AssetRigContractDecl['joints'][number]['parent'],
  code: 'asset.invalid-joint-parent' | 'asset.invalid-joint-mirror',
  message: string,
): string | null => {
  if (ref === null) return null;
  if (ref.segments.length === 1) return ref.segments[0]!;
  context.issue(state.path, ref.span, code, message);
  return null;
};

const readJointLimits = (
  context: AssemblyContext,
  state: AssemblyState,
  limits: AssetRigContractDecl['joints'][number]['limits'],
): JointLimits | null => {
  if (!limits) return null;
  const pitch = readLimitRange(context, state, limits.pitch);
  const yaw = readLimitRange(context, state, limits.yaw);
  const roll = readLimitRange(context, state, limits.roll);
  if (pitch === undefined && yaw === undefined && roll === undefined) return null;
  return freeze({
    ...(pitch ? { pitch } : {}),
    ...(yaw ? { yaw } : {}),
    ...(roll ? { roll } : {}),
  });
};

const buildRigJoints = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
) => {
  const joints = nullRecord<TypedRigContract['joints'][string]>();
  for (const joint of decl.joints) {
    if (joints[joint.id] !== undefined) {
      context.issue(
        state.path,
        joint.span,
        'asset.duplicate-joint',
        `Rig joint "${joint.id}" is declared more than once.`,
      );
    }
    const frame = buildTypedFrame(
      state.path,
      joint.frame,
      null,
      decl.handedness === 'left',
      joint.span,
      decl.handedness,
      context.issue,
    );
    const parent = readLocalJointRef(
      context,
      state,
      joint.parent,
      'asset.invalid-joint-parent',
      'Rig joint parents are local semantic joint names.',
    );
    const mirror = readLocalJointRef(
      context,
      state,
      joint.mirror,
      'asset.invalid-joint-mirror',
      'Rig mirror pairs are local semantic joint names.',
    );
    if (new Set(joint.channels).size !== joint.channels.length) {
      context.issue(
        state.path,
        joint.span,
        'asset.duplicate-joint-channel',
        'A rig joint cannot declare the same transform channel twice.',
      );
    }
    const limits = readJointLimits(context, state, joint.limits);
    if (frame !== null) {
      joints[joint.id] = freeze({
        id: joint.id,
        parent,
        ...jointBinding(joint),
        frame,
        channels: freeze([...joint.channels]),
        mirror,
        limits,
        span: joint.span,
      });
    }
  }
  return joints;
};

const validateJointMirror = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: TypedRigContract['joints'][string],
  joints: TypedRigContract['joints'],
): void => {
  if (joint.mirror === null) return;
  const other = joints[joint.mirror];
  if (joint.mirror === joint.id) {
    context.issue(
      state.path,
      joint.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${joint.id}" cannot mirror itself.`,
    );
  } else if (other === undefined || other.mirror !== joint.id) {
    context.issue(
      state.path,
      joint.span,
      'asset.invalid-joint-mirror',
      `Rig joint "${joint.id}" requires a reciprocal mirror pair.`,
    );
  } else if (
    joint.id < other.id &&
    (joint.channels.length !== other.channels.length ||
      joint.channels.some((c) => !other.channels.includes(c)))
  ) {
    context.issue(
      state.path,
      joint.span,
      'asset.mirror-channel-mismatch',
      `Mirrored joints "${joint.id}" and "${other.id}" must expose identical channels.`,
    );
  }
};

const checkRigAcyclic = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
): void => {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) {
      context.issue(
        state.path,
        joints[id]?.span ?? decl.span,
        'asset.rig-cycle',
        'Rig joint parents must form an acyclic tree.',
      );
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const parent = joints[id]?.parent;
    if (parent !== null && parent !== undefined) visit(parent);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of Object.keys(joints)) visit(id);
};

const validateRigJoints = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
): void => {
  for (const joint of Object.values(joints)) {
    if (joint.parent !== null && joints[joint.parent] === undefined) {
      context.issue(
        state.path,
        joint.span,
        'asset.missing-joint-parent',
        `Rig joint "${joint.id}" names a missing parent "${joint.parent}".`,
      );
    }
    validateJointMirror(context, state, joint, joints);
  }
  if (Object.values(joints).filter((j) => j.parent === null).length !== 1) {
    context.issue(
      state.path,
      decl.span,
      'asset.rig-root',
      'A rig contract requires exactly one semantic root joint.',
    );
  }
  checkRigAcyclic(context, state, decl, joints);
};

const buildRigSocket = (
  context: AssemblyContext,
  state: AssemblyState,
  socket: AssetRigContractDecl['sockets'][number],
  joints: TypedRigContract['joints'],
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): TypedRigSocket | null => {
  const contractEntry = context.resolve(state, socket.contract, 'socket-contract');
  const contract = contractEntry === null ? null : socketContracts[contractEntry.symbol.key];
  if (contractEntry !== null && contract === undefined) {
    context.issue(
      state.path,
      socket.contract.span,
      'asset.internal-reference',
      'Resolved socket contract is missing from the typed HIR index.',
    );
  }
  const joint = socket.joint.segments.length === 1 ? socket.joint.segments[0]! : '';
  if (socket.joint.segments.length !== 1 || joints[joint] === undefined) {
    context.issue(
      state.path,
      socket.joint.span,
      'asset.missing-socket-joint',
      'Rig sockets must bind one local semantic joint.',
    );
  }
  if (contractEntry === null || !contract) return null;
  const localFrame = buildTypedFrame(
    state.path,
    socket.frame,
    null,
    contract.handedness === 'left',
    socket.span,
    contract.handedness,
    context.issue,
  );
  return localFrame !== null && joint !== ''
    ? freeze({
        contract: contractEntry.symbol,
        joint,
        capacity: socket.capacity,
        frame: localFrame,
        span: socket.span,
      })
    : null;
};

const buildRigSockets = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): Readonly<Record<string, TypedRigSocket>> => {
  const sockets = nullRecord<TypedRigSocket>();
  for (const socket of decl.sockets) {
    if (sockets[socket.id] !== undefined) {
      context.issue(
        state.path,
        socket.span,
        'asset.duplicate-socket',
        `Rig socket "${socket.id}" is declared more than once.`,
      );
    }
    const built = buildRigSocket(context, state, socket, joints, socketContracts);
    if (built !== null) sockets[socket.id] = built;
  }
  return freeze(sockets);
};

const buildRigChains = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const chains = nullRecord<TypedRigChain>();
  for (const chain of decl.chains) {
    if (chains[chain.id] !== undefined)
      context.issue(
        state.path,
        chain.span,
        'asset.duplicate-chain',
        `Rig chain "${chain.id}" is declared more than once.`,
      );
    const ids: string[] = [];
    for (const ref of chain.joints) {
      const id = ref.segments.length === 1 ? ref.segments[0]! : '';
      if (id === '' || joints[id] === undefined)
        context.issue(
          state.path,
          ref.span,
          'asset.missing-chain-joint',
          `Chain "${chain.id}" references missing joint "${id}".`,
        );
      else ids.push(id);
    }
    chains[chain.id] = freeze({
      id: chain.id,
      joints: freeze(ids),
      span: chain.span,
    });
  }
  return freeze(chains);
};

const buildRigIkLimb = (
  context: AssemblyContext,
  state: AssemblyState,
  ik: AssetRigContractDecl['ikLimbs'][number],
  joints: TypedRigContract['joints'],
  onlyChildren: ReadonlyMap<string, string | null>,
): TypedRigIkLimb | null => {
  const upper = ik.chain[0].segments[0] ?? '';
  const lower = ik.chain[1].segments[0] ?? '';
  if (upper === lower || !joints[upper] || joints[lower]?.parent !== upper) {
    context.issue(
      state.path,
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires "${lower}" to be a direct child of "${upper}".`,
    );
    return null;
  }
  const endEffector =
    ik.endEffector === null ? onlyChildren.get(lower) : ik.endEffector.segments[0];
  if (
    !endEffector ||
    endEffector === upper ||
    endEffector === lower ||
    joints[endEffector]?.parent !== lower
  ) {
    context.issue(
      state.path,
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires a distinct end_effector directly under "${lower}". Specify it unless that joint has exactly one child.`,
    );
    return null;
  }
  return freeze({
    id: ik.id,
    chain: freeze([upper, lower] as const),
    endEffector,
    pole: ik.pole
      ? (evalRigVec3(context, state, ik.pole, 'vec3<ratio>') ?? [0, 0, -1])
      : ([0, 0, -1] as const),
    ground: ik.ground ? evalRigScalar(context, state, ik.ground, 'unit') : null,
    mirror: ik.mirror?.segments[0] ?? null,
    span: ik.span,
  });
};

const buildRigIkLimbs = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const ikLimbs = nullRecord<TypedRigIkLimb>();
  if (!decl.ikLimbs.length) return freeze(ikLimbs);
  const onlyChildren = new Map<string, string | null>();
  for (const { id, parent } of Object.values(joints))
    if (parent !== null) onlyChildren.set(parent, onlyChildren.has(parent) ? null : id);
  for (const ik of decl.ikLimbs) {
    if (ikLimbs[ik.id] !== undefined)
      context.issue(
        state.path,
        ik.span,
        'asset.duplicate-ik-limb',
        `Rig ik_limb "${ik.id}" is declared more than once.`,
      );
    const built = buildRigIkLimb(context, state, ik, joints, onlyChildren);
    if (built !== null) ikLimbs[ik.id] = built;
  }
  return freeze(ikLimbs);
};

const buildRigAnchors = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const anchors = nullRecord<TypedRigAnchor>();
  for (const anchor of decl.anchors) {
    if (anchors[anchor.id] !== undefined)
      context.issue(
        state.path,
        anchor.span,
        'asset.duplicate-anchor',
        `Rig anchor "${anchor.id}" is declared more than once.`,
      );
    const joint = anchor.joint.segments[0] ?? '';
    if (joints[joint] === undefined) {
      context.issue(
        state.path,
        anchor.joint.span,
        'asset.missing-anchor-joint',
        `Rig anchor "${anchor.id}" references missing joint "${joint}".`,
      );
      continue;
    }
    anchors[anchor.id] = freeze({
      id: anchor.id,
      ...(anchor.role && { role: anchor.role }),
      joint,
      offset: anchor.offset
        ? (evalRigVec3(context, state, anchor.offset, 'vec3<unit>') ?? [0, 0, 0])
        : ([0, 0, 0] as const),
      span: anchor.span,
    });
  }
  return freeze(anchors);
};

const buildRigExtras = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => ({
  chains: buildRigChains(context, state, decl, joints),
  ikLimbs: buildRigIkLimbs(context, state, decl, joints),
  anchors: buildRigAnchors(context, state, decl, joints),
});

export const buildRigContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  socketContracts: Readonly<Record<string, TypedSocketContract>>,
): TypedRigContract | null => {
  const decl = entry.declaration as AssetRigContractDecl;
  const frame = buildTypedFrame(
    state.path,
    decl.frame,
    null,
    decl.handedness === 'left',
    decl.span,
    decl.handedness,
    context.issue,
  );
  const joints = buildRigJoints(context, state, decl);
  validateRigJoints(context, state, decl, joints);
  const sockets = buildRigSockets(context, state, decl, joints, socketContracts);
  const extras = buildRigExtras(context, state, decl, joints);
  return frame === null
    ? null
    : freeze({
        symbol: entry.symbol,
        frame,
        handedness: decl.handedness,
        joints: freeze(joints),
        sockets,
        ...extras,
        span: decl.span,
      });
};

export const buildSkeleton = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
): TypedSkeleton | null => {
  const decl = entry.declaration as AssetSkeletonDecl;
  const rigEntry = context.resolve(state, decl.implements, 'rig-contract');
  if (rigEntry === null) return null;
  const rig = rigs[rigEntry.symbol.key];
  if (!rig) {
    context.issue(
      state.path,
      decl.implements.span,
      'asset.internal-reference',
      'Resolved rig contract is missing from the typed HIR index.',
    );
    return null;
  }
  const binds = nullRecord<TypedFrame>();
  for (const binding of decl.binds) {
    if (binds[binding.joint] !== undefined)
      context.issue(
        state.path,
        binding.span,
        'asset.duplicate-skeleton-bind',
        `Skeleton joint "${binding.joint}" is bound more than once.`,
      );
    if (rig.joints[binding.joint] === undefined) {
      context.issue(
        state.path,
        binding.span,
        'asset.unknown-skeleton-joint',
        `Skeleton binds a joint outside rig "${binding.joint}".`,
      );
      continue;
    }
    const frame = buildTypedFrame(
      state.path,
      binding.frame,
      binding.parentOrigin,
      rig.handedness === 'left',
      binding.span,
      rig.handedness,
      context.issue,
    );
    if (frame !== null) binds[binding.joint] = frame;
  }
  for (const joint of Object.keys(rig.joints)) {
    if (binds[joint] === undefined)
      context.issue(
        state.path,
        decl.span,
        'asset.missing-skeleton-bind',
        `Skeleton must implement semantic joint "${joint}" exactly once.`,
      );
  }
  return freeze({
    symbol: entry.symbol,
    rig: rig.symbol,
    binds: freeze(binds),
    span: decl.span,
  });
};
