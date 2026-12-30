import { readHitzoneEntry } from './assembly';
import { schemas, readFields } from '../syntax/modelReader';
import type { SourceSpan } from '../../source/contract';
import type { ProgramExpr } from '../syntax/contract';
import type {
  AssetAnchorDecl,
  AssetBindDecl,
  AssetChainDecl,
  AssetFrameDecl,
  AssetHitzoneDecl,
  AssetIkLimbDecl,
  AssetJointDecl,
  AssetJointLimitsDecl,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetRigContractDecl,
  AssetSkeletonDecl,
  AssetSocketContractDecl,
  AssetSocketDecl,
} from './contract';
import {
  join,
  nameOr,
  propertyValue,
  qualifiedFromName,
  readBraced,
  readProperties,
  readProperty,
  readSingleEntry,
  readUniqueFrame,
  valueName,
  type AssetReader,
} from './parserSupport';

const optionalTarget = (
  value: ProgramExpr | undefined,
  fallbackSpan: SourceSpan,
): AssetQualifiedName | null => {
  const name = nameOr(value, 'none');
  if (name === null || name === 'none') return null;
  return qualifiedFromName(name, value?.span ?? fallbackSpan);
};

type JointLimitRanges = Pick<AssetJointLimitsDecl, 'pitch' | 'yaw' | 'roll'>;
const readLimitRange = (reader: AssetReader): readonly [ProgramExpr, ProgramExpr] => {
  reader.expect('=', 'Expected = in joint limit.');
  const min = reader.expression();
  reader.expect('..', 'Expected .. in limits range.');
  const max = reader.expression();
  reader.finish();
  return Object.freeze([min, max] as const);
};

const readJointLimits = (reader: AssetReader): AssetJointLimitsDecl => {
  const start = reader.take();
  const ranges: Record<string, JointLimitRanges['pitch']> = Object.create(null);
  const props: AssetPropertyDecl[] = [];
  const close = readBraced(reader, 'joint limits', () => {
    const axis = reader.id('Expected joint limit axis.');
    const range = readLimitRange(reader);
    props.push({ kind: 'property', name: axis.value, value: range[0], span: axis.span });
    ranges[axis.value] = range;
  });
  readFields(reader, schemas.limits, props, start.span, 'invalid-property', 'duplicate-limit-axis');
  return Object.freeze({
    kind: 'limits',
    pitch: ranges.pitch ?? null,
    yaw: ranges.yaw ?? null,
    roll: ranges.roll ?? null,
    span: join(start.span, close.span),
  });
};

const readJoint = (reader: AssetReader): AssetJointDecl => {
  const optional = reader.checkWord('optional');
  if (optional) reader.take();
  const start = reader.expectWord('joint', 'Expected joint.');
  const id = reader.id('Expected a joint name.');
  const values: AssetPropertyDecl[] = [];
  let frame: AssetFrameDecl | null = null;
  let limits: AssetJointLimitsDecl | null = null;
  const close = readBraced(reader, 'a rig joint', () => {
    if (reader.checkWord('frame')) frame = readUniqueFrame(reader, frame);
    else if (reader.checkWord('limits')) {
      limits = readSingleEntry(
        reader,
        limits,
        'asset.duplicate-joint-limits',
        'A joint may contain only one limits block.',
        () => readJointLimits(reader),
      );
    } else if (reader.assignment()) values.push(readProperty(reader));
    else reader.scopeError('rig contract joint');
  });
  const {
    channels = [],
    leaf,
    role = null,
    side,
    limb,
    pair,
    locomotion,
    attachment,
    aim_weight: aimWeight,
    look_weight: lookWeight,
  } = readFields(reader, schemas.joint, values, id.span);
  const mirrorValue = propertyValue(values, 'mirror');
  return Object.freeze({
    kind: 'joint',
    ...(optional && { optional }),
    id: id.value,
    parent: optionalTarget(propertyValue(values, 'parent'), id.span),
    leaf,
    role,
    side,
    limb,
    pair,
    locomotion,
    attachment,
    aimWeight,
    lookWeight,
    frame,
    channels,
    mirror: optionalTarget(mirrorValue, id.span),
    limits,
    span: join(start.span, close.span),
  });
};

const framedBlock = (reader: AssetReader, scope: string) => {
  const values: AssetPropertyDecl[] = [];
  let frame: AssetFrameDecl | null = null;
  const close = readBraced(reader, scope, () => {
    if (reader.checkWord('frame')) frame = readUniqueFrame(reader, frame);
    else if (reader.assignment()) values.push(readProperty(reader));
    else reader.scopeError(scope);
  });
  return { frame, values, close };
};

const readSocket = (reader: AssetReader): AssetSocketDecl => {
  const start = reader.expectWord('socket', 'Expected socket.');
  const id = reader.id('Expected a socket name.');
  reader.expect(':', 'Expected : and a socket contract.');
  const contract = reader.qualified('Expected socket contract name.');
  const { values, frame, close } = framedBlock(reader, 'rig contract socket');
  const {
    joint: jointName,
    chain,
    assist,
    capacity = 'one',
  } = readFields(reader, schemas.socket, values, id.span);
  const joint = qualifiedFromName(
    jointName ?? null,
    propertyValue(values, 'joint')?.span ?? id.span,
  );
  return Object.freeze({
    kind: 'socket',
    id: id.value,
    contract,
    joint,
    chain,
    assist,
    capacity,
    frame,
    span: join(start.span, close.span),
  });
};

const readChain = (reader: AssetReader): AssetChainDecl => {
  const start = reader.expectWord('chain', 'Expected chain.');
  const id = reader.id('Expected a chain name.');
  let bounds: AssetChainDecl['bounds'];
  if (reader.match('[')) {
    const min = reader.expression();
    reader.expect('..', 'Expected .. between chain bounds.');
    bounds = [min, reader.expression()];
    reader.expect(']', 'Expected ] after chain bounds.');
  }
  reader.expect('=', 'Expected = after chain name.');
  reader.expect('[', 'Expected [ to begin chain joint list.');
  const joints: AssetQualifiedName[] = [];
  while (!reader.check(']') && !reader.end()) {
    joints.push(reader.qualified('Expected joint name in chain.'));
    if (!reader.match(',')) break;
  }
  const close = reader.expect(']', 'Expected ] to close chain joint list.');
  reader.finish();
  return Object.freeze({
    kind: 'chain',
    ...(bounds && { bounds }),
    id: id.value,
    joints: Object.freeze(joints),
    span: join(start.span, close.span),
  });
};

const readIkChainPair = (
  reader: AssetReader,
  chainExpr: ProgramExpr | undefined,
  span: SourceSpan,
): readonly [AssetQualifiedName, AssetQualifiedName] => {
  if (chainExpr?.kind !== 'vector' || chainExpr.values.length !== 2) {
    reader.failSpan('asset.invalid-ik-chain', 'ik_limb chain must list two joint names.', span);
    return Object.freeze([qualifiedFromName('', span), qualifiedFromName('', span)]);
  }
  const first = qualifiedFromName(valueName(chainExpr.values[0]!), chainExpr.values[0]!.span);
  const second = qualifiedFromName(valueName(chainExpr.values[1]!), chainExpr.values[1]!.span);
  return Object.freeze([first, second]);
};

const readIkLimb = (reader: AssetReader): AssetIkLimbDecl => {
  const start = reader.expectWord('ik_limb', 'Expected ik_limb.');
  const id = reader.id('Expected an ik_limb name.');
  const values = readProperties(reader, 'rig contract ik_limb');
  readFields(reader, schemas.ik_limb, values, id.span);
  const chain = readIkChainPair(reader, propertyValue(values, 'chain'), id.span);
  return Object.freeze({
    kind: 'ik-limb',
    id: id.value,
    chain,
    endEffector: optionalTarget(propertyValue(values, 'end_effector'), id.span),
    pole: propertyValue(values, 'pole') ?? null,
    ground: propertyValue(values, 'ground') ?? null,
    mirror: optionalTarget(propertyValue(values, 'mirror'), id.span),
    span: join(start.span, reader.prevSpan()),
  });
};

const readAnchor = (reader: AssetReader): AssetAnchorDecl => {
  const start = reader.expectWord('anchor', 'Expected anchor.');
  const id = reader.id('Expected an anchor name.');
  const values = readProperties(reader, 'rig contract anchor');
  const { joint: jointName, role } = readFields(reader, schemas.anchor, values, id.span);
  const jointExpr = propertyValue(values, 'joint');
  return Object.freeze({
    kind: 'anchor',
    ...(role === 'seat' ? { role } : {}),
    id: id.value,
    joint: qualifiedFromName(jointName ?? null, jointExpr?.span ?? id.span),
    offset: propertyValue(values, 'offset') ?? null,
    span: join(start.span, reader.prevSpan()),
  });
};

const readMask = (reader: AssetReader) => {
  const start = reader.take();
  const id = reader.id('Expected mask ID.');
  const props = readProperties(reader, 'rig mask');
  const {
    joints = [],
    priority = 0,
    weight = 1,
    mode = 'override',
  } = readFields(reader, schemas.poseMask, props, id.span);
  return {
    id: id.value,
    joints,
    priority,
    weight,
    mode,
    span: join(start.span, reader.prevSpan()),
  };
};
const readProfile = (reader: AssetReader) => {
  const start = reader.take();
  const id = reader.id('Expected gait profile name.');
  reader.expect(':', 'Expected profile source.');
  const source = reader.id('Expected a gait profile.');
  const properties = readProperties(reader, 'gait profile');
  readFields(reader, schemas.gaitProfile, properties, id.span);
  return {
    id: id.value,
    source: source.value,
    properties,
    span: join(start.span, reader.prevSpan()),
  };
};
interface RigContractState {
  readonly hitzones: Map<string, AssetHitzoneDecl>;
  readonly profiles: ReturnType<typeof readProfile>[];
  readonly masks: ReturnType<typeof readMask>[];
  frame: AssetFrameDecl | null;
  readonly properties: AssetPropertyDecl[];
  readonly joints: AssetJointDecl[];
  readonly sockets: AssetSocketDecl[];
  readonly chains: AssetChainDecl[];
  readonly ikLimbs: AssetIkLimbDecl[];
  readonly anchors: AssetAnchorDecl[];
}

const readRigEntry = (reader: AssetReader, state: RigContractState): void => {
  if (reader.checkWord('frame')) state.frame = readUniqueFrame(reader, state.frame);
  else if (reader.checkWord('handedness')) state.properties.push(readProperty(reader));
  else if (reader.checkWord('joint') || reader.checkWord('optional'))
    state.joints.push(readJoint(reader));
  else if (reader.checkWord('socket')) state.sockets.push(readSocket(reader));
  else if (reader.checkWord('profile')) state.profiles.push(readProfile(reader));
  else if (reader.checkWord('mask')) state.masks.push(readMask(reader));
  else if (reader.checkWord('chain')) state.chains.push(readChain(reader));
  else if (reader.checkWord('ik_limb')) state.ikLimbs.push(readIkLimb(reader));
  else if (reader.checkWord('anchor')) state.anchors.push(readAnchor(reader));
  else if (reader.checkWord('hitzone')) readHitzoneEntry(reader, state.hitzones);
  else reader.scopeError('rig contract');
};

const readBind = (reader: AssetReader): AssetBindDecl => {
  const start = reader.expectWord('bind', 'Expected bind.');
  const joint = reader.id('Expected a bound joint name.');
  const { values, frame, close } = framedBlock(reader, 'skeleton bind');
  const ambiguous = propertyValue(values, 'origin');
  if (ambiguous) {
    reader.failSpan(
      'asset.bind-coordinate-space',
      'Skeleton binds require parent_origin in the parent joint frame; ambiguous origin is not supported.',
      ambiguous.span,
    );
  }
  readFields(reader, schemas.bind, values, joint.span);
  return Object.freeze({
    kind: 'bind',
    joint: joint.value,
    parentOrigin: propertyValue(values, 'parent_origin') ?? null,
    frame,
    span: join(start.span, close.span),
  });
};

export const parseSocketContract = (
  reader: AssetReader,
  exported: boolean,
): AssetSocketContractDecl => {
  const start = reader.expectWord('resource', 'Expected resource.');
  const id = reader.id('Expected resource name.');
  reader.expect(':', 'Expected a resource type.');
  reader.expectWord('socket_contract', 'Expected resource type.');
  const { values, frame, close } = framedBlock(reader, 'socket contract');
  const { role, handedness = 'right' } = readFields(
    reader,
    schemas.socketContract,
    values,
    id.span,
  );
  return Object.freeze({
    kind: 'socket-contract',
    clearanceMin: propertyValue(values, 'clearance_min'),
    clearanceMax: propertyValue(values, 'clearance_max'),
    role,
    exported,
    id: id.value,
    handedness,
    frame,
    span: join(start.span, close.span),
  });
};

export const parseRigContract = (reader: AssetReader, exported: boolean): AssetRigContractDecl => {
  const start = reader.expectWord('resource', 'Expected resource.');
  const id = reader.id('Expected resource name.');
  reader.expect(':', 'Expected a resource type.');
  reader.expectWord('rig_contract', 'Expected resource type.');
  const state: RigContractState = {
    hitzones: new Map(),
    frame: null,
    properties: [],
    profiles: [],
    masks: [],
    joints: [],
    sockets: [],
    chains: [],
    ikLimbs: [],
    anchors: [],
  };
  const close = readBraced(reader, 'a rig contract', () => readRigEntry(reader, state));
  return Object.freeze({
    kind: 'rig-contract',
    exported,
    id: id.value,
    handedness:
      readFields(
        reader,
        schemas.rig,
        state.properties,
        id.span,
        'invalid-property',
        'duplicate-handedness',
      ).handedness ?? 'right',
    frame: state.frame,
    profiles: state.profiles,
    masks: state.masks,
    joints: Object.freeze(state.joints),
    sockets: Object.freeze(state.sockets),
    chains: Object.freeze(state.chains),
    ikLimbs: Object.freeze(state.ikLimbs),
    anchors: Object.freeze(state.anchors),
    hitzones: Object.freeze([...state.hitzones.values()]),
    span: join(start.span, close.span),
  });
};

export const parseSkeleton = (reader: AssetReader, exported: boolean): AssetSkeletonDecl => {
  const start = reader.expectWord('skeleton', 'Expected skeleton.');
  const id = reader.id('Expected a skeleton name.');
  reader.expect(':', 'Skeletons require : <rig-contract>.');
  const implementsName = reader.qualified('Expected rig contract name.');
  let reference: AssetQualifiedName | undefined;
  if (reader.checkWord('from')) {
    reader.take();
    reference = reader.qualified('Expected a reference skeleton.');
  }
  const binds: AssetBindDecl[] = [];
  const close = readBraced(reader, 'a skeleton', () => {
    if (reader.checkWord('bind')) binds.push(readBind(reader));
    else reader.scopeError('skeleton');
  });
  return Object.freeze({
    kind: 'skeleton',
    exported,
    id: id.value,
    implements: implementsName,
    reference,
    binds: Object.freeze(binds),
    span: join(start.span, close.span),
  });
};
