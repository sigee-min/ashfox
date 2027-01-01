import { choices, compareText } from '@ashfox/internal-contracts';
import type { JointLimits, RigJoint } from '../../../../animation/contract';
import { isMountRole, jointBinding } from '../../../../model/joint';
import type { MotionPurpose } from '../../../../model/motion';
import type {
  AssetAssemblyDecl,
  AssetAssemblyUse,
  AssetParamSetDecl,
  AssetQualifiedName,
  AssetRigContractDecl,
  AssetSkeletonDecl,
  AssetSocketContractDecl,
} from '../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import { sha256Digest } from '../../../../provenance/digest';
import type { ResolvedDesignExpr } from '../textureBinding';
import type { SourceSpan } from '../../../../project/source/contract';
import {
  IDENTITY_FRAME,
  checkGraphAcyclic,
  composeAssetFrames,
  fractionToFloat,
  motionId,
  nullRecord,
  resolveChain,
  type AssetExactFrame,
  type AssetSymbolId,
  type TypedAssetAssembly,
  type TypedAssetUse,
  type TypedAssemblyConnection,
  type TypedComponent,
  type TypedHitZone,
  type TypedMotion,
  type TypedPort,
  type TypedRigContract,
  type TypedRigIkLimb,
  type TypedSkeleton,
  type TypedSurface,
} from '../ir';
import { dottedExprName, toAssetCanonicalNumber, type AssetValue } from '../value';
import { buildProfiles } from './motion';
import {
  collectRecord,
  exactInt,
  localSeg,
  readRigContract,
  type AssemblyEntry,
  type LowerScope,
} from './scope';

// ── Socket contracts, rig contracts & skeletons ──────────────────────────────────────────────

export const buildSocketContract = (
  s: LowerScope,
  entry: AssemblyEntry,
): import('../ir').TypedSocketContract | null => {
  const decl = entry.declaration as AssetSocketContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  if (!frame) return null;
  if (frame.origin.some((v) => v.numerator !== 0n))
    return s.fail(
      decl.frame?.span ?? decl.span,
      'asset.socket-contract-origin',
      'Socket contract frames must have an exact zero origin.',
    );
  const { handedness, clearanceMin, clearanceMax } = decl;
  if (!clearanceMin && !clearanceMax) return { handedness };
  const min = clearanceMin && s.vec3(clearanceMin, 'vec3<unit>');
  const max = clearanceMax && s.vec3(clearanceMax, 'vec3<unit>');
  if (
    !min ||
    !max ||
    !min.every((v, i) => Number.isFinite(v) && Number.isFinite(max[i]) && v < max[i]!)
  )
    return s.fail(
      decl.span,
      'asset.socket-clearance',
      'Socket clearance requires finite clearance_min and clearance_max with positive extent on every axis.',
    );
  return { handedness, clearance: { min, max } };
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
    if (min > max) s.badProp(range[0].span, 'Joint limit minimum must not exceed maximum.');
    else out[axis] = [min, max];
  }
  return Object.keys(out).length > 0 ? out : null;
};

const validateMirrorPairs = <
  T extends { readonly id: string; readonly mirror: string | null; readonly span: SourceSpan },
>(
  s: LowerScope,
  items: Readonly<Record<string, T>>,
  code: string,
  label: string,
  onPair: (item: T, other: T) => void,
): void => {
  for (const item of Object.values(items)) {
    if (item.mirror === null) continue;
    const other = items[item.mirror];
    if (item.mirror === item.id)
      s.issue(item.span, code, `${label} "${item.id}" cannot mirror itself.`);
    else if (!other || other.mirror !== item.id)
      s.issue(item.span, code, `${label} "${item.id}" requires a reciprocal mirror pair.`);
    else if (item.id < other.id) onPair(item, other);
  }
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

const validAimJoint = (
  joint: Pick<RigJoint, 'lookWeight' | 'aimWeight' | 'channels'>,
  limits?: JointLimits | null,
) =>
  joint.channels.includes('rotation') &&
  [joint.aimWeight, joint.lookWeight].every((w) => w === undefined || (w > 0 && w <= 1)) &&
  [limits?.pitch, limits?.yaw].every(
    (r) => r && r[0] >= -180 && r[0] <= 0 && r[1] >= 0 && r[1] <= 180,
  );

const validateJointChannels = (s: LowerScope, j: AssetRigContractDecl['joints'][number]) => {
  if (
    j.leaf &&
    (j.optional ||
      !j.parent ||
      !j.channels.includes(j.leaf.startsWith('hinge') ? 'rotation' : 'position'))
  )
    s.badProp(j.span, 'A leaf needs a required child joint with its motion channel.');
  if (j.optional && !j.parent) s.badProp(j.span, 'The root of a rig is required.');
  if (new Set(j.channels).size !== j.channels.length)
    s.issue(
      j.span,
      'asset.duplicate-joint-channel',
      'A rig joint cannot declare the same transform channel twice.',
    );
  const limits = readJointLimits(s, j.limits);
  if ((j.aimWeight !== undefined || j.lookWeight !== undefined) && !validAimJoint(j, limits))
    s.badProp(
      j.span,
      'Aim and look require positive weights, a rotation channel and pitch/yaw limits containing zero within ±180 degrees.',
    );
  return limits;
};

const buildRigJoints = (s: LowerScope, decl: AssetRigContractDecl): TypedRigContract['joints'] => {
  const readLocal = (
    ref: AssetRigContractDecl['joints'][number]['parent'],
    code: 'asset.invalid-joint-parent' | 'asset.invalid-joint-mirror',
    msg: string,
  ): string | null => (ref === null ? null : (localSeg(ref) ?? s.fail(ref.span, code, msg)));
  const joints = collectRecord(s, decl.joints, 'asset.duplicate-joint', 'Rig joint', (j) => {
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
    const limits = validateJointChannels(s, j);
    return jf
      ? {
          id: j.id,
          ...(j.optional && { optional: true }),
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
    else if (joints[j.parent]?.leaf) s.badProp(j.span, 'A rigid leaf cannot carry another joint.');
  }
  validateMirrorPairs(s, joints, 'asset.invalid-joint-mirror', 'Rig joint', (j, other) => {
    if (
      j.channels.length !== other.channels.length ||
      j.channels.some((c) => !other.channels.includes(c))
    )
      s.issue(
        j.span,
        'asset.mirror-channel-mismatch',
        `Mirrored joints "${j.id}" and "${other.id}" must expose identical channels.`,
      );
  });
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

type CheckedRigIkLimb = TypedRigIkLimb & {
  readonly mirror: string | null;
  readonly span: SourceSpan;
};

const buildRigIkLimb = (
  s: LowerScope,
  ik: AssetRigContractDecl['ikLimbs'][number],
  joints: TypedRigContract['joints'],
  onlyChildren: ReadonlyMap<string, string | null>,
): CheckedRigIkLimb | null => {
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
  if (
    !joints[upper]!.channels.includes('rotation') ||
    !joints[lower]!.channels.includes('rotation')
  )
    return s.fail(
      ik.span,
      'asset.invalid-ik-channel',
      `IK limb "${ik.id}" chain joints "${upper}" and "${lower}" must declare the rotation channel.`,
    );
  const pole = ik.pole ? s.vec3(ik.pole, 'vec3<ratio>') : ([0, 0, -1] as const);
  if (!pole) return null;
  const poleLen = Math.hypot(pole[0], pole[1], pole[2]);
  if (!Number.isFinite(poleLen) || poleLen <= 1e-6)
    return s.fail(
      ik.pole?.span ?? ik.span,
      'asset.invalid-ik-pole',
      `IK limb "${ik.id}" pole must be a finite non-zero vector.`,
    );
  return {
    id: ik.id,
    chain: [upper, lower],
    endEffector,
    pole,
    ground: ik.ground ? s.scalar(ik.ground, 'unit') : null,
    mirror: ik.mirror?.segments[0] ?? null,
    span: ik.span,
  };
};

const validateIkMirrors = (
  s: LowerScope,
  ikLimbs: Readonly<Record<string, CheckedRigIkLimb>>,
  joints: TypedRigContract['joints'],
): void =>
  validateMirrorPairs(s, ikLimbs, 'asset.invalid-ik-mirror', 'IK limb', (ik, other) => {
    const pairs = [
      [ik.chain[0], other.chain[0]],
      [ik.chain[1], other.chain[1]],
      [ik.endEffector, other.endEffector],
    ] as const;
    if (pairs.some(([a, b]) => joints[a]?.mirror !== b))
      s.issue(
        ik.span,
        'asset.invalid-ik-mirror',
        `Mirrored IK limbs "${ik.id}" and "${other.id}" must bind reciprocally mirrored joints.`,
      );
    const aLen = Math.hypot(ik.pole[0], ik.pole[1], ik.pole[2]);
    const bLen = Math.hypot(other.pole[0], other.pole[1], other.pole[2]);
    if (
      Math.hypot(
        -ik.pole[0] / aLen - other.pole[0] / bLen,
        ik.pole[1] / aLen - other.pole[1] / bLen,
        ik.pole[2] / aLen - other.pole[2] / bLen,
      ) > 1e-4
    )
      s.issue(
        ik.span,
        'asset.invalid-ik-pole',
        `Mirrored IK limbs "${ik.id}" and "${other.id}" must have X-mirrored pole directions.`,
      );
  });

const validateSkeletonIkLimbs = (
  s: LowerScope,
  rig: TypedRigContract,
  binds: Readonly<Record<string, AssetExactFrame>>,
  span: SourceSpan,
): void => {
  const limbs = Object.values(rig.ikLimbs);
  if (limbs.length === 0) return;
  const cache = new Map<string, AssetExactFrame | null>();
  const worldPos = (id: string): readonly [number, number, number] | null => {
    const frame = resolveChain(
      id,
      cache,
      (j) => rig.joints[j]?.parent,
      () => IDENTITY_FRAME,
      (j, parent) => (binds[j] ? composeAssetFrames(parent, binds[j]!) : null),
    );
    return frame
      ? [
          fractionToFloat(frame.origin[0]),
          fractionToFloat(frame.origin[1]),
          fractionToFloat(frame.origin[2]),
        ]
      : null;
  };
  for (const ik of limbs) {
    const u = worldPos(ik.chain[0]);
    const l = worldPos(ik.chain[1]);
    const e = worldPos(ik.endEffector);
    if (!u || !l || !e) continue;
    const side = rig.joints[ik.endEffector]?.side ?? rig.joints[ik.chain[0]]?.side ?? ik.id;
    const upperLen = Math.hypot(l[0] - u[0], l[1] - u[1], l[2] - u[2]);
    const lowerLen = Math.hypot(e[0] - l[0], e[1] - l[1], e[2] - l[2]);
    if (upperLen <= 1e-6 || lowerLen <= 1e-6) {
      s.issue(
        span,
        'asset.invalid-ik-length',
        `IK limb "${ik.id}" (${side}) requires non-zero bind segment lengths.`,
      );
    }
    if (ik.ground !== null && e[1] - ik.ground < -1e-6) {
      const residual = ik.ground - e[1];
      s.issue(
        span,
        'asset.invalid-ik-sole',
        `IK limb "${ik.id}" (${side}) rest end_effector Y=${e[1].toFixed(4)}u is below ground=${ik.ground.toFixed(4)}u (residual=${residual.toFixed(4)}u).`,
      );
    }
  }
};

const buildRigAnchors = (
  s: LowerScope,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
  sockets: TypedRigContract['sockets'],
) =>
  collectRecord(s, decl.anchors, 'asset.duplicate-anchor', 'Rig anchor', (a) => {
    if (sockets[a.id]) s.badProp(a.span, 'Use a distinct anchor ID.');
    const joint = readRigJoint(
      s,
      a.joint,
      joints,
      'asset.missing-anchor-joint',
      `Rig anchor "${a.id}" references missing joint "${a.joint.segments[0] ?? ''}".`,
    );
    return joint
      ? {
          id: a.id,
          ...(a.role && { role: a.role }),
          joint,
          offset: (a.offset && s.vec3(a.offset, 'vec3<unit>')) || ([0, 0, 0] as const),
        }
      : null;
  });

const buildChains = (
  s: LowerScope,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  const bounded = new Set<string>();
  return collectRecord(s, decl.chains, 'asset.duplicate-chain', 'Rig chain', (ch) => {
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
    if (!ch.bounds) return { id: ch.id, joints: ids };
    const [min, max] = ch.bounds.map((expr) => Number(exactInt(s.num(expr, 'integer'), 'integer')));
    if (!min || min < 1 || min > ids.length || max !== ids.length)
      return s.badProp(ch.span, 'Chain requires 1 <= minimum <= maximum and one joint per slot.');
    for (const [i, id] of ids.entries()) {
      const j = joints[id]!;
      if (bounded.has(id) || j.optional || (i && j.parent !== ids[i - 1]))
        return s.badProp(
          ch.joints[i]!.span,
          'Bounded chains require distinct ordered parent links.',
        );
      bounded.add(id);
    }
    return { id: ch.id, minimum: min, joints: ids };
  });
};

const buildMasks = (
  s: LowerScope,
  decl: AssetRigContractDecl,
  joints: TypedRigContract['joints'],
) => {
  if (decl.masks.length > 64)
    s.badProp(decl.span, 'At most 64 pose masks fit the native animation graph.');
  const masks = collectRecord(
    s,
    decl.masks,
    'asset.duplicate-mask',
    'Pose mask',
    ({ id, priority, weight, mode, joints: members, span }) => {
      if (
        id === 'full' ||
        !members.length ||
        new Set(members).size !== members.length ||
        members.some((j) => !joints[j])
      )
        s.badProp(span, 'Name a distinct partial mask with unique bound joints.');
      return { id, priority, weight, mode, joints: members };
    },
  );
  return Object.values(masks).sort((a, b) => a.priority - b.priority || compareText(a.id, b.id));
};

const lowerHitzones = (
  s: LowerScope,
  decl: AssetRigContractDecl | AssetAssemblyDecl,
): TypedHitZone[] =>
  (decl.hitzones ?? []).map((hz) => {
    const val = hz.multiplier !== null ? s.scalar(hz.multiplier, 'ratio') : null;
    if (val !== null && val <= 0)
      s.issue(
        hz.multiplier!.span,
        'asset.invalid-hitzone-multiplier',
        `Hitzone "${hz.id}" multiplier must be > 0.`,
      );
    return {
      inherited: decl.kind === 'rig-contract',
      id: hz.id,
      bone: hz.bone.segments.join('.'),
      shape: hz.shape,
      multiplier: val ?? 1,
      tag: hz.tag ?? hz.id,
      span: hz.span,
    };
  });

export const buildRigContract = (s: LowerScope, entry: AssemblyEntry): TypedRigContract | null => {
  const decl = entry.declaration as AssetRigContractDecl;
  const frame = s.frame(decl.frame, decl.handedness, decl.span);
  const joints = buildRigJoints(s, decl);
  const sockets = collectRecord(s, decl.sockets, 'asset.duplicate-socket', 'Rig socket', (sk) => {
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
      ? {
          contract: res.entry.symbol,
          joint,
          chain: sk.chain,
          assist: sk.assist,
          capacity: sk.capacity,
          frame: lf,
          span: sk.span,
        }
      : null;
  });
  const chains = buildChains(s, decl, joints);
  const onlyChildren = new Map<string, string | null>();
  for (const { id, parent } of decl.ikLimbs.length ? Object.values(joints) : [])
    if (parent !== null) onlyChildren.set(parent, onlyChildren.has(parent) ? null : id);
  const checkedIkLimbs = collectRecord(
    s,
    decl.ikLimbs,
    'asset.duplicate-ik-limb',
    'Rig ik_limb',
    (ik) => buildRigIkLimb(s, ik, joints, onlyChildren),
  );
  validateIkMirrors(s, checkedIkLimbs, joints);
  const ikLimbs = nullRecord<TypedRigIkLimb>();
  for (const [id, { mirror: _, span: __, ...limb }] of Object.entries(checkedIkLimbs))
    ikLimbs[id] = limb;
  const anchors = buildRigAnchors(s, decl, joints, sockets);
  return frame
    ? {
        symbol: entry.symbol,
        handedness: decl.handedness,
        profiles: buildProfiles(s, decl.profiles),
        masks: buildMasks(s, decl, joints),
        hitzones: lowerHitzones(s, decl),
        joints,
        sockets,
        chains,
        ikLimbs,
        anchors,
      }
    : null;
};

const bindChains = (
  s: LowerScope,
  rig: TypedRigContract,
  binds: TypedSkeleton['binds'],
  span: SourceSpan,
) => {
  const omitted = new Map<string, string>();
  const chains = nullRecord<TypedRigContract['chains'][string]>();
  for (const chain of Object.values(rig.chains)) {
    const active = chain.joints.filter((id) => binds[id]);
    if (chain.minimum !== undefined) {
      if (active.length < chain.minimum || active.some((id, i) => chain.joints[i] !== id))
        s.badProp(
          span,
          `Chain "${chain.id}" requires a contiguous prefix of ${chain.minimum}..${chain.joints.length} joints.`,
        );
      const last = active.at(-1);
      if (last) for (const id of chain.joints.slice(active.length)) omitted.set(id, last);
    }
    if (active.length) chains[chain.id] = { ...chain, joints: active };
  }
  return { chains, omitted };
};

const boundAttachments = <T extends { joint: string }>(
  binds: TypedSkeleton['binds'],
  items: Readonly<Record<string, T>>,
) => {
  const active = nullRecord<T>();
  for (const [id, item] of Object.entries(items)) if (binds[item.joint]) active[id] = item;
  return active;
};

const resolveTopology = (
  s: LowerScope,
  rig: TypedRigContract,
  binds: TypedSkeleton['binds'],
  span: SourceSpan,
): TypedRigContract => {
  const { chains, omitted } = bindChains(s, rig, binds, span);
  const absent = new Map<string, boolean | null>();
  const skipped = (id: string) =>
    resolveChain(
      id,
      absent,
      (key) => rig.joints[key]?.parent,
      () => false,
      (key, ancestor) => ancestor || Boolean(rig.joints[key]?.optional && !binds[key]),
    );
  const joints = nullRecord<TypedRigContract['joints'][string]>();
  for (const j of Object.values(rig.joints)) {
    const parent = j.parent && (omitted.get(j.parent) ?? j.parent);
    if (binds[j.id]) {
      if (parent && !binds[parent])
        s.badProp(span, 'Joint ' + j.id + ' requires parent ' + parent + '.');
      joints[j.id] = parent === j.parent ? j : { ...j, parent };
    } else if (!omitted.has(j.id) && (!parent || !skipped(j.id))) {
      joints[j.id] = j;
      s.issue(
        span,
        'asset.missing-skeleton-bind',
        `Skeleton must implement semantic joint "${j.id}" exactly once.`,
      );
    }
  }
  if (Object.keys(joints).length === Object.keys(rig.joints).length) return rig;
  const ikLimbs = nullRecord<TypedRigIkLimb>();
  for (const ik of Object.values(rig.ikLimbs)) {
    if (!binds[ik.endEffector]) continue;
    if (
      joints[ik.endEffector]?.parent !== ik.chain[1] ||
      joints[ik.chain[1]]?.parent !== ik.chain[0]
    )
      s.badProp(span, 'Incomplete IK chain ' + ik.id);
    ikLimbs[ik.id] = ik;
  }
  return {
    ...rig,
    joints,
    chains,
    ikLimbs,
    masks: rig.masks
      .map((m) => ({ ...m, joints: m.joints.filter((id) => binds[id]) }))
      .filter((m) => m.joints.length),
    sockets: boundAttachments(binds, rig.sockets),
    anchors: boundAttachments(binds, rig.anchors),
  };
};

const validateGrips = (s: LowerScope, rig: TypedRigContract, binds: TypedSkeleton['binds']) => {
  const writes = new Set<string>();
  let support = false;
  for (const socket of Object.values(rig.sockets)) {
    const { chain, assist, span, contract } = socket;
    if (contract.socketRole === 'support') {
      if (support) s.badProp(span, 'Ambiguous support target.');
      support = true;
    }
    if (!chain && !assist) continue;
    const links = chain && rig.chains[chain]?.joints;
    if (contract.socketRole !== 'grip' || !links || links.length !== 3) {
      s.badProp(span, 'Grip sockets require a bound two-link chain.');
      continue;
    }
    validateGripLinks(s, rig, binds, socket, links);
    if (!assist) continue;
    const other = rig.sockets[assist];
    const root = other?.chain && rig.chains[other.chain]?.joints[0];
    if (!root || root === links[0] || writes.has(root))
      s.badProp(span, 'Expected a unique assisting grip on a different chain.');
    else writes.add(root);
  }
};

const validateGripLinks = (
  s: LowerScope,
  rig: TypedRigContract,
  binds: TypedSkeleton['binds'],
  socket: TypedRigContract['sockets'][string],
  links: readonly string[],
) => {
  let joint: string | null = socket.joint;
  const count = Object.keys(rig.joints).length;
  for (let i = 0; joint && joint !== links[2] && i < count; i++)
    joint = rig.joints[joint]?.parent ?? null;
  if (joint !== links[2])
    s.badProp(socket.span, 'Grip socket must descend from its chain endpoint.');
  for (let i = 0; i < 2; i++) {
    const child = links[i + 1]!;
    if (
      rig.joints[child]?.parent !== links[i] ||
      !rig.joints[links[i]!]!.channels.includes('rotation')
    )
      s.badProp(socket.span, 'Grip chains require successive rotating links.');
    const frame = binds[child];
    if (frame && Math.hypot(...frame.origin.map(fractionToFloat)) <= 1e-6)
      s.badProp(socket.span, 'Singular grip bind.');
  }
};

export const buildSkeleton = (s: LowerScope, entry: AssemblyEntry): TypedSkeleton | null => {
  const decl = entry.declaration as AssetSkeletonDecl;
  const resolved = readRigContract(s, decl.implements);
  if (!resolved) return null;
  const rig = resolved.value;
  const binds = nullRecord<AssetExactFrame>();
  for (const b of decl.binds) {
    if (binds[b.joint] !== undefined)
      s.dup(b.span, 'asset.duplicate-skeleton-bind', 'Skeleton joint', b.joint, 'bound');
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
  const concrete = resolveTopology(s, rig, binds, decl.span);
  validateSkeletonIkLimbs(s, concrete, binds, decl.span);
  validateGrips(s, concrete, binds);
  const reference = decl.reference && s.resolve(decl.reference, 'skeleton')?.symbol;
  return { symbol: entry.symbol, rig: concrete, binds, reference };
};

// ── Asset assembly ───────────────────────────────────────────────────────────────────────────

type AssemblyInstance = Readonly<{ span: SourceSpan; ports: readonly TypedPort[] }>;

const bindSurface = (
  s: LowerScope,
  surface: TypedSurface,
  binding: AssetParamSetDecl,
  design?: ResolvedDesignExpr,
): AssetSymbolId | null => {
  const source = surface.textureSource;
  const span = design?.span ?? binding.value.span;
  const colors: string[] = [];
  const before = s.context.errorCount();
  const color = (expr: ProgramExpr): ProgramExpr => {
    if (expr.kind !== 'name') return expr;
    const field = design?.fields?.get(expr.value);
    if (field?.kind !== 'color') {
      s.issue(
        span,
        'asset.invalid-color-role',
        `Surface role "${expr.value}" requires a color field.`,
      );
      return expr;
    }
    const value = field.value.toLowerCase();
    colors.push(value);
    return { kind: 'color', value, span: expr.span };
  };
  const resolve = (expr: ProgramExpr): ProgramExpr => {
    if (expr.kind === 'call' && expr.name === 'ramp' && expr.args.length === 2)
      return { ...expr, args: [color(expr.args[0]!), expr.args[1]!] };
    if (expr.kind === 'call' && expr.name === 'channel' && expr.args.length === 1)
      return { ...expr, args: [resolve(expr.args[0]!)] };
    if (expr.kind === 'vector') return { ...expr, values: expr.values.map(color) };
    return color(expr);
  };
  const statements = source?.payload.statements.map((st) => {
    if (st.kind !== 'palette') return st;
    s.context.chargeTree(s.path, span, st.properties.length);
    return { ...st, properties: st.properties.map((p) => ({ ...p, value: resolve(p.value) })) };
  });
  if (s.context.errorCount() !== before) return null;
  if (!design) return surface.symbol;
  if (!source || !statements || !colors.length)
    return s.fail(
      span,
      'asset.invalid-color-role',
      'Expected a design supplying surface color roles.',
    );
  const key = surface.symbol.key + ':' + sha256Digest(colors.join(''));
  const bound = (s.tables.surfaces[key] ??= {
    ...surface,
    symbol: { ...surface.symbol, key },
    textureSource: { ...source, payload: { ...source.payload, statements } },
  });
  return bound.symbol;
};

const bindUsePort = (
  s: LowerScope,
  b: AssetParamSetDecl,
  port: TypedPort,
  skeleton: TypedSkeleton,
  portBindings: Record<string, AssetSymbolId>,
): void => {
  if (port.domain === 'socket')
    return s.issue(
      b.span,
      'asset.socket-port-binding',
      'Socket ports are bound only by connect provider -> required statements.',
    );
  if (port.direction !== 'requires')
    return s.issue(
      b.span,
      'asset.provided-port-binding',
      'Provided component ports cannot be bound by an assembly use.',
    );
  const expr = b.value;
  const args =
    port.domain === 'surface' && expr.kind === 'call' && expr.name === 'bind' ? expr.args : null;
  const name = args ? args.length === 2 && dottedExprName(args[0]!) : dottedExprName(expr);
  if (!name)
    return s.issue(
      expr.span,
      'asset.invalid-port-binding',
      `Expected a qualified ${port.domain} name${port.domain === 'surface' ? ' or bind(surface, design)' : ''}.`,
    );
  const target = s.resolve(
    { kind: 'qualified-name', segments: name.split('.'), span: expr.span },
    port.domain === 'rig' ? 'rig-contract' : 'surface',
  );
  if (!target) return;
  if (port.domain === 'rig') {
    if (target.symbol.key === skeleton.rig.symbol.key && target.symbol.key === port.type.key)
      portBindings[b.id] = target.symbol;
    else
      s.issue(
        b.span,
        'asset.port-binding-mismatch',
        'The bound rig must match both the component port type and the selected skeleton rig.',
      );
    return;
  }
  const surface = s.tables.surfaces[target.symbol.key];
  if (surface && surface.contract.key === port.type.key) {
    const symbol = bindSurface(s, surface, b, args?.[1]);
    if (symbol) portBindings[b.id] = symbol;
  } else
    s.issue(
      b.span,
      'asset.port-binding-mismatch',
      'A component surface port must bind a concrete surface implementing its nominal contract.',
    );
};

const buildAssemblyUse = (
  s: LowerScope,
  use: AssetAssemblyUse,
  comp: TypedComponent,
  skeleton: TypedSkeleton,
  instances: Map<string, AssemblyInstance>,
): TypedAssetUse => {
  if (instances.has(use.id))
    s.dup(use.span, 'asset.duplicate-instance', 'Component instance', use.id);
  const ports = new Map(comp.ports.map((port) => [port.id, port]));
  const portBindings = nullRecord<AssetSymbolId>();
  const seenPorts = new Set<string>();
  const parameters = nullRecord<AssetValue>();
  const seenParams = new Set<string>();
  for (const set of use.parameterSets) {
    const port = ports.get(set.id);
    if (port) {
      s.uniqueDup(
        seenPorts,
        set.id,
        set.span,
        'asset.duplicate-port-binding',
        'Component port',
        'bound',
      );
      bindUsePort(s, set, port, skeleton, portBindings);
      continue;
    }
    s.uniqueDup(
      seenParams,
      set.id,
      set.span,
      'asset.duplicate-parameter-set',
      'Component parameter',
      'set',
    );
    const type = comp.parameters[set.id];
    if (type === undefined) {
      s.issue(
        set.span,
        'asset.unknown-parameter',
        `Component use sets an undeclared parameter "${set.id}".`,
        undefined,
        choices(set.id, Object.keys(comp.parameters)),
      );
      continue;
    }
    const val = s.eval(set.value, type);
    if (val !== null) parameters[set.id] = val;
  }
  for (const id of Object.keys(comp.parameters)) {
    if (seenParams.has(id)) continue;
    const fallback = comp.parameterDefaults?.[id];
    if (fallback !== undefined) parameters[id] = fallback;
    else
      s.issue(
        use.span,
        'asset.missing-parameter',
        `Component parameter "${id}" must be set exactly once.`,
      );
  }
  for (const port of comp.ports)
    if (port.direction === 'requires' && port.domain !== 'socket' && !seenPorts.has(port.id))
      s.issue(
        use.span,
        'asset.missing-port-binding',
        `Required component port "${port.id}" must be bound by the assembly.`,
      );
  instances.set(use.id, { span: use.span, ports: comp.ports });
  return { component: comp.symbol, id: use.id, parameters, portBindings, span: use.span };
};

const checkRequiredSockets = (
  s: LowerScope,
  instances: ReadonlyMap<string, AssemblyInstance>,
  requiredConnected: ReadonlySet<string>,
) => {
  for (const [id, item] of instances)
    for (const port of item.ports)
      if (
        port.domain === 'socket' &&
        port.direction === 'requires' &&
        !requiredConnected.has(`${id}.${port.id}`)
      )
        s.issue(
          item.span,
          'asset.missing-socket-connection',
          'Every required socket port needs exactly one provider connection.',
        );
};

const buildAssemblyConnections = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
): readonly TypedAssemblyConnection[] => {
  const connections: TypedAssemblyConnection[] = [];
  const requiredConnected = new Set<string>();
  const usedProviders = new Set<string>();
  const socketPort = (endpoint: readonly string[], direction: TypedPort['direction']) => {
    if (direction === 'provides' && endpoint[0] === 'skeleton') {
      const socket = rig.sockets[endpoint[1]!];
      return socket && { type: socket.contract, capacity: socket.capacity };
    }
    const port = instances.get(endpoint[0]!)?.ports.find((p) => p.id === endpoint[1]);
    return port?.domain === 'socket' && port.direction === direction ? port : undefined;
  };
  const edges = nullRecord<Set<string>>();
  for (const item of decl.connections) {
    const [from, to] = [item.from.segments, item.to.segments];
    if (from.length !== 2 || to.length !== 2) {
      s.issue(
        item.span,
        'asset.invalid-connection',
        'Connections require provider.port -> required.port endpoints.',
      );
      continue;
    }
    const targetPort = socketPort(to, 'requires');
    if (!targetPort) {
      s.issue(
        item.span,
        'asset.socket-direction',
        'Connection targets must be declared required socket ports.',
      );
      continue;
    }
    const provider = socketPort(from, 'provides');
    if (from[0] === 'skeleton' && !provider && targetPort.type.socketRole === 'armor') {
      s.issue(
        item.span,
        'armor.unsupported-slot',
        `Armor slot "${from[1]!}" is not declared on rig contract "${rig.symbol.name}".`,
      );
      continue;
    }
    if (provider?.type.key !== targetPort.type.key || !isMountRole(provider.type.socketRole)) {
      s.issue(
        item.span,
        'asset.socket-mismatch',
        'Use matching equipment sockets with explicit endpoints. Effect and support targets cannot mount equipment.',
      );
      continue;
    }
    s.unique(
      requiredConnected,
      to.join('.'),
      item.span,
      'asset.socket-cardinality',
      'Every required socket endpoint must connect exactly once.',
    );
    if (provider.capacity === 'one')
      s.unique(
        usedProviders,
        from.join('.'),
        item.span,
        'asset.socket-cardinality',
        'A one-capacity provider cannot feed multiple required endpoints.',
      );
    if (from[0] !== 'skeleton') (edges[from[0]!] ??= new Set()).add(to[0]!);
    connections.push({
      fromInstance: from[0]!,
      fromPort: from[1]!,
      toInstance: to[0]!,
      toPort: to[1]!,
      span: item.span,
    });
  }
  checkRequiredSockets(s, instances, requiredConnected);
  checkGraphAcyclic(
    instances.keys(),
    (id) => edges[id] ?? [],
    (id) =>
      s.issue(
        connections.find((c) => c.toInstance === id)?.span ?? decl.span,
        'asset.socket-cycle',
        'Socket provider connections must not form a cycle.',
      ),
  );
  return connections;
};

const buildAssemblySettings = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
): TypedAssetAssembly['settings'] => {
  const st = decl.settings;
  const density = st?.density ? s.num(st.density, 'integer') : null;
  const validDensity = exactInt(density, 'integer') === 16n;
  if (!st || !validDensity || st.forward === null)
    s.issue(
      decl.span,
      'asset.invalid-settings',
      'Asset assemblies require density = 16 and a horizontal forward direction.',
    );
  const crowdEval = st?.crowd ? s.eval(st.crowd, 'bool') : null;
  let crowdFps = 30;
  if (st?.crowdFps) {
    const fpsEval = s.num(st.crowdFps, 'integer');
    if (fpsEval) {
      const conv = toAssetCanonicalNumber(
        fpsEval.value,
        { minimum: 1, maximum: 120, integral: true },
        st.crowdFps.span,
      );
      if (conv.ok) crowdFps = conv.value;
      else
        s.issue(
          st.crowdFps.span,
          'asset.invalid-settings',
          'Asset settings crowd_fps must be an integer between 1 and 120.',
        );
    }
  }
  return {
    forward: st?.forward ?? null,
    profile: st?.profile ?? null,
    ...(st?.budgetProfile && { budgetProfile: st.budgetProfile }),
    ...(crowdEval?.kind === 'boolean' && crowdEval.value ? { crowd: true, crowdFps } : {}),
  };
};

const missingBinding = (rig: TypedRigContract, motion: TypedMotion) => {
  const hasAnchor = (id: string) => rig.joints[id] || rig.anchors[id] || rig.sockets[id];
  for (const foot of motion.layers.flatMap((layer) => layer.gait?.feet ?? [])) {
    if (!rig.ikLimbs[foot.limb]) return foot.limb;
    if (!hasAnchor(foot.anchor)) return foot.anchor;
  }
  for (const ik of motion.iks) if (!rig.ikLimbs[ik.limb]) return ik.limb;
  for (const secondary of motion.secondaries)
    if (!(secondary.targetKind === 'joint' ? rig.joints : rig.chains)[secondary.targetId])
      return secondary.targetId;
  for (const { anchor, semantic } of motion.cues) {
    if (anchor && !hasAnchor(anchor)) return anchor;
    if (semantic === 'grip_window' && !Object.values(rig.sockets).some((s) => s.assist))
      return 'grip';
  }
  return null;
};

const unavailableTarget = (s: LowerScope, rig: TypedRigContract, motion: TypedMotion) => {
  if (rig === s.tables.rigs[rig.symbol.key]) return null;
  const targets = [
    ...(motion.requiredJoints ?? []),
    ...motion.poses.flatMap((p) => p.entries.map((e) => e.target)),
    ...[motion, ...motion.layers].flatMap((l) => [...l.tracks, ...l.waves].map((t) => t.target)),
    ...motion.layers.flatMap((l) => [...(l.mask ?? []), ...Object.values(l.gait?.joints ?? {})]),
    ...Object.values(motion.combat).flatMap((ops) =>
      ops.map((op: { jointId?: string }) => op.jointId),
    ),
    ...(motion.source && motion.source.kind !== 'flight'
      ? motion.source.loads.map((load) => load.joint)
      : []),
  ];
  const missing = targets.find((id) => id && !rig.joints[id]);
  if (missing) return missing;
  if (
    motion.source?.kind === 'chain' &&
    motion.source.joints.filter((id) => rig.joints[id]).length < 2
  )
    return 'chain';
  return missingBinding(rig, motion);
};

const resolveActions = (s: LowerScope, decl: AssetAssemblyDecl, rig: TypedRigContract) => {
  const required = nullRecord<{ purpose: MotionPurpose; candidates: TypedMotion[] }>();
  const implicit = nullRecord<TypedMotion[]>();
  const bound = new Set<TypedMotion>();
  for (const { action, purpose, binding, span } of decl.motions) {
    if (required[action]) s.dup(span, 'asset.duplicate-action', 'Action', action);
    const key = binding && s.resolve(binding, 'motion')?.symbol.key;
    if (binding && !key) return null;
    const motion = key ? s.tables.motions[key] : undefined;
    if (motion && !bound.has(motion)) {
      const target = unavailableTarget(s, rig, motion);
      if (target)
        return s.fail(
          span,
          'asset.incompatible-action',
          `Action "${action}" requires unavailable target "${target}".`,
        );
      bound.add(motion);
    }
    const role = purpose ?? motion?.purpose;
    if (!role) return s.fail(span, 'asset.missing-purpose', 'A bound motion needs a purpose.');
    const candidates = motion ? [motion] : binding ? [] : (implicit[role] ??= []);
    required[action] = { purpose: role, candidates };
  }
  return { required, implicit, bound };
};

const bindActions = (s: LowerScope, decl: AssetAssemblyDecl, rig: TypedRigContract) => {
  const resolved = resolveActions(s, decl, rig);
  if (!resolved) return null;
  const { required, implicit, bound } = resolved;
  for (const motion of bound) if (motion.purpose) implicit[motion.purpose]?.push(motion);
  for (const { symbol } of Object.keys(implicit).length ? s.state.symbols.values() : []) {
    const motion = s.tables.motions[symbol.key];
    if (!motion?.purpose || bound.has(motion)) continue;
    const candidates = implicit[motion.purpose];
    if (candidates && !unavailableTarget(s, rig, motion)) candidates.push(motion);
  }
  const actions = nullRecord<string>();
  const selected = new Map<string, AssetSymbolId>();
  for (const [action, { purpose, candidates }] of Object.entries(required)) {
    const matches = candidates.filter(
      (motion) => motion.rig.key === rig.symbol.key && motion.purpose === purpose,
    );
    if (matches.length !== 1) {
      const reason = matches.length ? 'ambiguous' : candidates.length ? 'incompatible' : 'missing';
      return s.fail(
        decl.span,
        `asset.${reason}-action`,
        `Action "${action}" (${purpose}) is ${reason} on rig "${rig.symbol.key}".`,
      );
    }
    const symbol = matches[0]!.symbol;
    const id = motionId('clip', symbol.key);
    actions[action] = id;
    selected.set(id, symbol);
    s.reference(symbol);
  }
  return {
    actions,
    motions: [...selected.keys()].sort(compareText).map((id) => selected.get(id)!),
  };
};

type StateSource = NonNullable<AssetAssemblyDecl['states']>;
type States = NonNullable<TypedAssetAssembly['states']>;
function stateValues(s: LowerScope, pose: StateSource['poses'][number], parts: States['parts']) {
  const entries = new Map(pose.entries.map((e) => [e.target, e]));
  if (entries.size !== parts.length || entries.size !== pose.entries.length)
    s.badProp(pose.code.span, 'Specify each rigid part once.');
  return parts.map(({ joint, motion }) => {
    const entry = entries.get(joint);
    const hinge = motion.startsWith('hinge');
    if (!entry || entry.property !== (hinge ? 'rotation' : 'position')) {
      s.badProp(pose.code.span, 'Missing or invalid rigid channel for ' + joint);
      return 0;
    }
    const axis = 'xyz'.indexOf(motion.slice(-1));
    const v = s.vec3(entry.value, hinge ? 'vec3<degree>' : 'vec3<unit>');
    if (
      !v ||
      v.some((n, i) => !Number.isFinite(n) || Math.abs(n) > (i !== axis ? 0 : hinge ? 180 : 256))
    )
      s.badProp(entry.span, 'Invalid local displacement for ' + motion);
    return v?.[axis] ?? 0;
  });
}

function stateTransitions(
  s: LowerScope,
  source: StateSource,
  codes: Map<string, number>,
): States['transitions'] {
  const seen = new Set<number>();
  return source.transitions.map((edge) => {
    const from = codes.get(edge.from) ?? -1,
      to = codes.get(edge.to) ?? -1;
    const id = from * 16 + to;
    if (from < 0 || to < 0 || from === to || seen.has(id))
      s.badProp(edge.span, 'Expected distinct known states and a unique directed edge.');
    seen.add(id);
    let duration = 0;
    const cues: States['transitions'][number]['cues'][number][] = [];
    for (const { name, value, span } of edge.properties) {
      if (name === 'duration') duration = s.scalar(value, 'second') ?? 0;
      else if (
        (name === 'sound' || name === 'vfx') &&
        value.kind === 'string' &&
        value.value.trim()
      )
        cues.push({ kind: name, name: value.value });
      else s.badProp(span, 'Expected a sound or VFX binding.');
    }
    if (!Number.isFinite(duration) || duration < 0 || duration > 10)
      s.badProp(edge.span, 'Transition duration must be 0..10 seconds.');
    return { from, to, duration, cues };
  });
}

function buildStates(s: LowerScope, source: StateSource, rig: TypedRigContract): States {
  const parts = Object.values(rig.joints).flatMap((j) =>
    j.leaf ? [{ joint: j.id, motion: j.leaf }] : [],
  );
  if (parts.length > 16) s.badProp(source.span, 'States support at most 16 rigid parts.');
  const codes = new Map<string, number>();
  const used = new Set<number>();
  const poses = source.poses.map((pose) => {
    const code = Number(exactInt(s.eval(pose.code, 'integer')) ?? -1n);
    if (codes.has(pose.name) || used.has(code) || code < 0 || code > 15)
      s.badProp(pose.code.span, 'Expected unique state name and code in 0..15.');
    codes.set(pose.name, code);
    used.add(code);
    return { name: pose.name, code, values: stateValues(s, pose, parts) };
  });
  const initial = codes.get(source.initial);
  if (initial === undefined) s.badProp(source.span, 'Expected a declared initial state.');
  return {
    initial: initial ?? 0,
    parts,
    poses,
    transitions: stateTransitions(s, source, codes),
  };
}

export const buildAssetAssembly = (
  s: LowerScope,
  entry: AssemblyEntry,
): TypedAssetAssembly | null => {
  const decl = entry.declaration as AssetAssemblyDecl;
  const settings = buildAssemblySettings(s, decl);
  const skelEntry = decl.skeleton ? s.resolve(decl.skeleton, 'skeleton') : null;
  if (!skelEntry)
    return s.fail(
      decl.span,
      'asset.missing-skeleton',
      'Asset assemblies require a concrete skeleton.',
    );
  const skeleton = s.tables.skeletons[skelEntry.symbol.key];
  const rig = skeleton?.rig;
  if (!skeleton || !rig) return null;
  const instances = new Map<string, AssemblyInstance>();
  const typedUses: TypedAssetUse[] = [];
  for (const use of decl.uses) {
    const ce = s.resolve(use.component, 'component');
    const comp = ce ? s.tables.components[ce.symbol.key] : undefined;
    if (!comp) continue;
    for (const binding of comp.jointBindings)
      if (!rig.joints[binding.rigJoint])
        s.badProp(use.span, 'Component requires unavailable joint ' + binding.rigJoint);
    typedUses.push(buildAssemblyUse(s, use, comp, skeleton, instances));
  }
  const zones = new Map(rig.hitzones.map((zone) => [zone.id, zone]));
  for (const zone of lowerHitzones(s, decl)) zones.set(zone.id, zone);
  const hitzones = [...zones.values()];
  for (const zone of hitzones)
    if (!rig.joints[zone.bone])
      s.issue(
        zone.inherited ? decl.skeleton!.span : zone.span,
        'asset.invalid-hitzone-bone',
        `Hitzone "${zone.id}" references missing bone "${zone.bone}".`,
      );
  const selection = bindActions(s, decl, rig);
  if (!selection) return null;
  return {
    symbol: entry.symbol,
    settings,
    skeleton: skeleton.symbol,
    actions: selection.actions,
    ...(decl.states ? { states: buildStates(s, decl.states, rig) } : {}),
    motions: selection.motions,
    uses: typedUses,
    connections: buildAssemblyConnections(s, decl, instances, rig),
    ...(hitzones.length > 0 ? { hitzones } : {}),
    span: decl.span,
  };
};
