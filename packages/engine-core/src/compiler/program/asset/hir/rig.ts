import { choices } from '@ashfox/internal-contracts';
import type { JointLimits } from '../../../../animation/contract';
import { jointBinding } from '../../../../model/joint';
import type {
  AssetAssemblyDecl,
  AssetAssemblyUse,
  AssetParamSetDecl,
  AssetQualifiedName,
  AssetRigContractDecl,
  AssetSkeletonDecl,
  AssetSocketContractDecl,
} from '../../../../project/program/asset/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import {
  checkGraphAcyclic,
  nullRecord,
  type AssetIntegerValue,
  type AssetSymbolId,
  type TypedAssetAssembly,
  type TypedAssetUse,
  type TypedAssemblyConnection,
  type TypedComponent,
  type TypedFrame,
  type TypedHitZone,
  type TypedRigContract,
  type TypedRigIkLimb,
  type TypedSkeleton,
  type TypedSocketContract,
} from '../ir';
import {
  assetExactNumber,
  assetNumberValue,
  dottedExprName,
  toAssetCanonicalNumber,
  type AssetValue,
} from '../value';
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
    if (min > max) s.badProp(range[0].span, 'Joint limit minimum must not exceed maximum.');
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
      ? { contract: res.entry.symbol, joint, capacity: sk.capacity, frame: lf, span: sk.span }
      : null;
  });
  const chains = collectRecord(s, decl.chains, 'asset.duplicate-chain', 'Rig chain', (ch) => {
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
  const ikLimbs = collectRecord(s, decl.ikLimbs, 'asset.duplicate-ik-limb', 'Rig ik_limb', (ik) =>
    buildRigIkLimb(s, ik, joints, onlyChildren),
  );
  const anchors = collectRecord(s, decl.anchors, 'asset.duplicate-anchor', 'Rig anchor', (a) => {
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
  });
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
  for (const joint of Object.keys(rig.joints))
    if (!binds[joint])
      s.issue(
        decl.span,
        'asset.missing-skeleton-bind',
        `Skeleton must implement semantic joint "${joint}" exactly once.`,
      );
  return { symbol: entry.symbol, rig: rig.symbol, binds, span: decl.span };
};

// ── Asset assembly ───────────────────────────────────────────────────────────────────────────

type AssemblyInstance = Readonly<{ use: AssetAssemblyUse; component: TypedComponent }>;

const bindUsePort = (
  s: LowerScope,
  b: { port: string; target: AssetQualifiedName; span: SourceSpan },
  comp: TypedComponent,
  skeleton: TypedSkeleton,
  portBindings: Record<string, AssetSymbolId>,
): void => {
  const port = comp.ports.find((p) => p.id === b.port);
  if (!port)
    return s.issue(
      b.span,
      'asset.unknown-port-binding',
      `Component binding names an undeclared port "${b.port}".`,
      undefined,
      choices(
        b.port,
        comp.ports.map((p) => p.id),
      ),
    );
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
  const target = s.resolve(b.target, port.domain === 'rig' ? 'rig-contract' : 'surface');
  if (!target) return;
  if (port.domain === 'rig') {
    if (target.symbol.key === skeleton.rig.key && target.symbol.key === port.type.key)
      portBindings[b.port] = target.symbol;
    else
      s.issue(
        b.span,
        'asset.port-binding-mismatch',
        'The bound rig must match both the component port type and the selected skeleton rig.',
      );
    return;
  }
  const surface = s.tables.surfaces[target.symbol.key];
  if (surface && surface.contract.key === port.type.key) portBindings[b.port] = target.symbol;
  else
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
  const portNames = new Set(comp.ports.map((p) => p.id));
  const paramSets: AssetParamSetDecl[] = [];
  const portList: { port: string; target: AssetQualifiedName; span: SourceSpan }[] = [];
  for (const entry of use.parameterSets) {
    if (!portNames.has(entry.id)) {
      paramSets.push(entry);
      continue;
    }
    const expr = entry.value;
    const segs =
      expr.kind === 'name'
        ? expr.value.split('.')
        : expr.kind === 'member' && expr.object.kind === 'name'
          ? (dottedExprName(expr)?.split('.') ?? null)
          : null;
    if (!segs)
      s.issue(
        expr.span,
        'asset.invalid-port-binding',
        `Component port binding "${entry.id}" requires a qualified symbol.`,
      );
    else
      portList.push({
        port: entry.id,
        target: { kind: 'qualified-name', segments: segs, span: expr.span },
        span: entry.span,
      });
  }
  const parameters = nullRecord<AssetValue>();
  const seenParams = new Set<string>();
  for (const set of paramSets) {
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
  const portBindings = nullRecord<AssetSymbolId>();
  const seenPorts = new Set<string>();
  for (const b of portList) {
    s.uniqueDup(
      seenPorts,
      b.port,
      b.span,
      'asset.duplicate-port-binding',
      'Component port',
      'bound',
    );
    bindUsePort(s, b, comp, skeleton, portBindings);
  }
  for (const port of comp.ports)
    if (port.direction === 'requires' && port.domain !== 'socket' && !seenPorts.has(port.id))
      s.issue(
        use.span,
        'asset.missing-port-binding',
        `Required component port "${port.id}" must be bound by the assembly.`,
      );
  instances.set(use.id, { use, component: comp });
  return { component: comp.symbol, id: use.id, parameters, portBindings, span: use.span };
};

const resolveConnSource = (
  from: readonly string[],
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
) => {
  if (from[0] === 'skeleton') {
    const sk = rig.sockets[from[1]!];
    return { inst: null, type: sk?.contract, cap: sk?.capacity, skelMissing: sk === undefined };
  }
  const inst = instances.get(from[0]!) ?? null;
  const sp = inst?.component.ports.find((p) => p.id === from[1]);
  return {
    inst,
    type: sp?.domain === 'socket' && sp.direction === 'provides' ? sp.type : undefined,
    cap: sp?.capacity,
    skelMissing: false,
  };
};

const buildAssemblyConnections = (
  s: LowerScope,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<string, AssemblyInstance>,
  rig: TypedRigContract,
): readonly TypedAssemblyConnection[] => {
  const connections: TypedAssemblyConnection[] = [];
  const requiredConnected = new Set<string>();
  const providerUseCount = new Map<string, number>();
  const edges = new Map<string, Set<string>>();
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
    const targetPort = instances.get(to[0]!)?.component.ports.find((p) => p.id === to[1]);
    if (targetPort?.domain !== 'socket' || targetPort.direction !== 'requires') {
      s.issue(
        item.span,
        'asset.socket-direction',
        'Connection targets must be declared required socket ports.',
      );
      continue;
    }
    const src = resolveConnSource(from, instances, rig);
    if (src.skelMissing && targetPort.type.socketRole === 'armor') {
      s.issue(
        item.span,
        'armor.unsupported-slot',
        `Armor slot "${from[1]!}" is not declared on rig contract "${rig.symbol.name}".`,
      );
      continue;
    }
    if (!src.type || src.type.key !== targetPort.type.key) {
      s.issue(
        item.span,
        'asset.socket-mismatch',
        'Connected socket contracts must match nominally and have explicit endpoints.',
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
    const providerKey = from.join('.');
    const count = (providerUseCount.get(providerKey) ?? 0) + 1;
    providerUseCount.set(providerKey, count);
    if (src.cap === 'one' && count > 1)
      s.issue(
        item.span,
        'asset.socket-cardinality',
        'A one-capacity provider cannot feed multiple required endpoints.',
      );
    if (src.inst) {
      let targets = edges.get(from[0]!);
      if (!targets) edges.set(from[0]!, (targets = new Set()));
      targets.add(to[0]!);
    }
    connections.push({
      fromInstance: from[0]!,
      fromPort: from[1]!,
      toInstance: to[0]!,
      toPort: to[1]!,
      span: item.span,
    });
  }
  for (const [id, item] of instances)
    for (const port of item.component.ports)
      if (
        port.domain === 'socket' &&
        port.direction === 'requires' &&
        !requiredConnected.has(`${id}.${port.id}`)
      )
        s.issue(
          item.use.span,
          'asset.missing-socket-connection',
          'Every required socket port needs exactly one provider connection.',
        );
  checkGraphAcyclic(
    instances.keys(),
    (id) => edges.get(id) ?? [],
    () =>
      s.issue(
        decl.span,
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
    density: validDensity
      ? (density as AssetIntegerValue)
      : (assetNumberValue(assetExactNumber(0n, 1n, 'plain')) as AssetIntegerValue),
    forward: st?.forward ?? null,
    profile: st?.profile ?? null,
    ...(crowdEval?.kind === 'boolean' && crowdEval.value ? { crowd: true, crowdFps } : {}),
  };
};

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
  const rig = skeleton ? s.tables.rigs[skeleton.rig.key] : undefined;
  if (!skeleton || !rig) return null;
  const instances = new Map<string, AssemblyInstance>();
  const typedUses: TypedAssetUse[] = [];
  for (const use of decl.uses) {
    const ce = s.resolve(use.component, 'component');
    const comp = ce ? s.tables.components[ce.symbol.key] : undefined;
    if (comp) typedUses.push(buildAssemblyUse(s, use, comp, skeleton, instances));
  }
  const hitzones: TypedHitZone[] = (decl.hitzones ?? []).map((hz) => {
    const val = hz.multiplier !== null ? s.scalar(hz.multiplier, 'ratio') : null;
    if (val !== null && val <= 0)
      s.issue(
        hz.multiplier!.span,
        'asset.invalid-hitzone-multiplier',
        `Hitzone "${hz.id}" multiplier must be > 0.`,
      );
    return {
      id: hz.id,
      bone: hz.bone.segments.join('.'),
      shape: hz.shape,
      multiplier: val ?? 1,
      tag: hz.tag ?? hz.id,
      span: hz.span,
    };
  });
  const motions: AssetSymbolId[] = [];
  const motionKeys = new Set<string>();
  for (const ref of decl.motions) {
    const me = s.resolve(ref, 'motion');
    const motion = me ? s.tables.motions[me.symbol.key] : undefined;
    if (!motion) continue;
    s.unique(
      motionKeys,
      motion.symbol.key,
      ref.span,
      'asset.duplicate-motion',
      'An asset cannot select the same motion more than once.',
    );
    if (motion.rig.key !== skeleton.rig.key)
      s.issue(
        ref.span,
        'asset.nominal-mismatch',
        'Motion rig contract is incompatible with the assembly skeleton.',
      );
    motions.push(motion.symbol);
  }
  return {
    symbol: entry.symbol,
    settings,
    skeleton: skeleton.symbol,
    motions,
    uses: typedUses,
    connections: buildAssemblyConnections(s, decl, instances, rig),
    ...(hitzones.length > 0 ? { hitzones } : {}),
    span: decl.span,
  };
};
