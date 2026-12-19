import type { JointLimits } from '../../../../animation/contract';
import { jointBinding } from '../../../../model/joint';
import type {
  AssetQualifiedName,
  AssetRigContractDecl,
  AssetSkeletonDecl,
  AssetSocketContractDecl,
} from '../../../../project/program/asset/contract';
import {
  checkGraphAcyclic,
  nullRecord,
  type TypedFrame,
  type TypedRigContract,
  type TypedRigIkLimb,
  type TypedSkeleton,
  type TypedSocketContract,
} from '../ir';
import {
  collectRecord,
  localSeg,
  readRigContract,
  type AssemblyEntry,
  type LowerScope,
} from './scope';

const dupRig = (noun: string) => (id: string) => `Rig ${noun} "${id}" is declared more than once.`;

export const buildSocketContract = (
  s: LowerScope,
  entry: AssemblyEntry,
): TypedSocketContract | null => {
  const decl = entry.declaration as AssetSocketContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  if (!frame) return null;
  if (frame.origin.some((v) => v.numerator !== 0n))
    return s.fail(
      decl.frame?.span ?? decl.span,
      'asset.socket-contract-origin',
      'Socket contract frames must have an exact zero origin.',
    );
  return { symbol: entry.symbol, handedness: decl.handedness, frame, span: decl.span };
};

const readJointLimits = (
  s: LowerScope,
  limits: AssetRigContractDecl['joints'][number]['limits'],
): JointLimits | null => {
  if (!limits) return null;
  const out: {
    pitch?: readonly [number, number];
    yaw?: readonly [number, number];
    roll?: readonly [number, number];
  } = {};
  for (const axis of ['pitch', 'yaw', 'roll'] as const) {
    const range = limits[axis];
    if (!range) continue;
    const [min, max] = [s.scalar(range[0], 'degree'), s.scalar(range[1], 'degree')];
    if (min === null || max === null) continue;
    if (min > max)
      s.issue(
        range[0].span,
        'asset.invalid-property',
        'Joint limit minimum must not exceed maximum.',
      );
    else out[axis] = [min, max];
  }
  return Object.keys(out).length > 0 ? out : null;
};

const readRigJoint = (
  s: LowerScope,
  ref: AssetQualifiedName,
  joints: TypedRigContract['joints'],
  code: string,
  msg: string,
): string | null => {
  const id = localSeg(ref) ?? '';
  if (id && joints[id]) return id;
  s.issue(ref.span, code, msg);
  return null;
};

const buildRigJoints = (s: LowerScope, decl: AssetRigContractDecl): TypedRigContract['joints'] => {
  const readLocal = (
    ref: AssetRigContractDecl['joints'][number]['parent'],
    code: 'asset.invalid-joint-parent' | 'asset.invalid-joint-mirror',
    msg: string,
  ): string | null => (ref === null ? null : (localSeg(ref) ?? s.fail(ref.span, code, msg)));
  const joints = collectRecord(s, decl.joints, 'asset.duplicate-joint', dupRig('joint'), (j) => {
    const jf = s.frame(j.frame, decl.handedness, j.span);
    const parent = readLocal(
      j.parent,
      'asset.invalid-joint-parent',
      'Rig joint parents are local semantic joint names.',
    );
    const mirror = readLocal(
      j.mirror,
      'asset.invalid-joint-mirror',
      'Rig mirror pairs are local semantic joint names.',
    );
    if (new Set(j.channels).size !== j.channels.length)
      s.issue(
        j.span,
        'asset.duplicate-joint-channel',
        'A rig joint cannot declare the same transform channel twice.',
      );
    const limits = readJointLimits(s, j.limits);
    return jf
      ? {
          id: j.id,
          parent,
          ...jointBinding(j),
          frame: jf,
          channels: [...j.channels],
          mirror,
          limits,
          span: j.span,
        }
      : null;
  });
  let roots = 0;
  for (const j of Object.values(joints)) {
    if (j.parent === null) roots += 1;
    else if (!joints[j.parent])
      s.issue(
        j.span,
        'asset.missing-joint-parent',
        `Rig joint "${j.id}" names a missing parent "${j.parent}".`,
      );
    if (j.mirror === null) continue;
    const other = joints[j.mirror];
    if (j.mirror === j.id)
      s.issue(j.span, 'asset.invalid-joint-mirror', `Rig joint "${j.id}" cannot mirror itself.`);
    else if (!other || other.mirror !== j.id)
      s.issue(
        j.span,
        'asset.invalid-joint-mirror',
        `Rig joint "${j.id}" requires a reciprocal mirror pair.`,
      );
    else if (
      j.id < other.id &&
      (j.channels.length !== other.channels.length ||
        j.channels.some((c) => !other.channels.includes(c)))
    )
      s.issue(
        j.span,
        'asset.mirror-channel-mismatch',
        `Mirrored joints "${j.id}" and "${other.id}" must expose identical channels.`,
      );
  }
  if (roots !== 1)
    s.issue(
      decl.span,
      'asset.rig-root',
      'A rig contract requires exactly one semantic root joint.',
    );
  checkGraphAcyclic(
    Object.keys(joints),
    (id) => (joints[id]?.parent ? [joints[id]!.parent!] : []),
    (id) =>
      s.issue(
        joints[id]?.span ?? decl.span,
        'asset.rig-cycle',
        'Rig joint parents must form an acyclic tree.',
      ),
  );
  return joints;
};

const buildRigIkLimb = (
  s: LowerScope,
  ik: AssetRigContractDecl['ikLimbs'][number],
  joints: TypedRigContract['joints'],
  onlyChildren: ReadonlyMap<string, string | null>,
): TypedRigIkLimb | null => {
  const [upper, lower] = [ik.chain[0].segments[0] ?? '', ik.chain[1].segments[0] ?? ''];
  if (upper === lower || !joints[upper] || joints[lower]?.parent !== upper)
    return s.fail(
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires "${lower}" to be a direct child of "${upper}".`,
    );
  const endEffector =
    ik.endEffector === null ? onlyChildren.get(lower) : ik.endEffector.segments[0];
  if (
    !endEffector ||
    endEffector === upper ||
    endEffector === lower ||
    joints[endEffector]?.parent !== lower
  )
    return s.fail(
      ik.span,
      'asset.missing-ik-joint',
      `IK limb "${ik.id}" requires a distinct end_effector directly under "${lower}". Specify it unless that joint has exactly one child.`,
    );
  return {
    id: ik.id,
    chain: [upper, lower],
    endEffector,
    pole: ik.pole ? (s.vec3(ik.pole, 'vec3<ratio>') ?? [0, 0, -1]) : [0, 0, -1],
    ground: ik.ground ? s.scalar(ik.ground, 'unit') : null,
    mirror: ik.mirror?.segments[0] ?? null,
    span: ik.span,
  };
};

export const buildRigContract = (s: LowerScope, entry: AssemblyEntry): TypedRigContract | null => {
  const decl = entry.declaration as AssetRigContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  const joints = buildRigJoints(s, decl);
  const sockets = collectRecord(
    s,
    decl.sockets,
    'asset.duplicate-socket',
    dupRig('socket'),
    (sk) => {
      const res = s.resolveIn(
        sk.contract,
        'socket-contract',
        s.tables.socketContracts,
        'Resolved socket contract is missing from the typed HIR index.',
      );
      const joint = readRigJoint(
        s,
        sk.joint,
        joints,
        'asset.missing-socket-joint',
        'Rig sockets must bind one local semantic joint.',
      );
      if (!res) return null;
      const lf = s.frame(sk.frame, res.value.handedness, sk.span);
      return lf && joint
        ? { contract: res.entry.symbol, joint, capacity: sk.capacity, frame: lf, span: sk.span }
        : null;
    },
  );
  const chains = collectRecord(s, decl.chains, 'asset.duplicate-chain', dupRig('chain'), (ch) => {
    const ids: string[] = [];
    for (const ref of ch.joints) {
      const id = readRigJoint(
        s,
        ref,
        joints,
        'asset.missing-chain-joint',
        `Chain "${ch.id}" references missing joint "${localSeg(ref) ?? ''}".`,
      );
      if (id !== null) ids.push(id);
    }
    return { id: ch.id, joints: ids, span: ch.span };
  });
  const onlyChildren = new Map<string, string | null>();
  for (const { id, parent } of decl.ikLimbs.length ? Object.values(joints) : [])
    if (parent !== null) onlyChildren.set(parent, onlyChildren.has(parent) ? null : id);
  const ikLimbs = collectRecord(
    s,
    decl.ikLimbs,
    'asset.duplicate-ik-limb',
    dupRig('ik_limb'),
    (ik) => buildRigIkLimb(s, ik, joints, onlyChildren),
  );
  const anchors = collectRecord(
    s,
    decl.anchors,
    'asset.duplicate-anchor',
    dupRig('anchor'),
    (a) => {
      const joint = a.joint.segments[0] ?? '';
      if (!joints[joint])
        return s.fail(
          a.joint.span,
          'asset.missing-anchor-joint',
          `Rig anchor "${a.id}" references missing joint "${joint}".`,
        );
      return {
        id: a.id,
        ...(a.role && { role: a.role }),
        joint,
        offset: (a.offset && s.vec3(a.offset, 'vec3<unit>')) || ([0, 0, 0] as const),
        span: a.span,
      };
    },
  );
  return frame
    ? {
        symbol: entry.symbol,
        frame,
        handedness: decl.handedness,
        joints,
        sockets,
        chains,
        ikLimbs,
        anchors,
        span: decl.span,
      }
    : null;
};

export const buildSkeleton = (s: LowerScope, entry: AssemblyEntry): TypedSkeleton | null => {
  const decl = entry.declaration as AssetSkeletonDecl;
  const resolved = readRigContract(s, decl.implements);
  if (!resolved) return null;
  const rig = resolved.value;
  const binds = nullRecord<TypedFrame>();
  for (const b of decl.binds) {
    if (binds[b.joint] !== undefined)
      s.issue(
        b.span,
        'asset.duplicate-skeleton-bind',
        `Skeleton joint "${b.joint}" is bound more than once.`,
      );
    if (!rig.joints[b.joint]) {
      s.issue(
        b.span,
        'asset.unknown-skeleton-joint',
        `Skeleton binds a joint outside rig "${b.joint}".`,
      );
      continue;
    }
    const frame = s.frame(b.frame, rig.handedness, b.span, b.parentOrigin);
    if (frame) binds[b.joint] = frame;
  }
  for (const joint of Object.keys(rig.joints))
    if (!binds[joint])
      s.issue(
        decl.span,
        'asset.missing-skeleton-bind',
        `Skeleton must implement semantic joint "${joint}" exactly once.`,
      );
  return { symbol: entry.symbol, rig: rig.symbol, binds, span: decl.span };
};
