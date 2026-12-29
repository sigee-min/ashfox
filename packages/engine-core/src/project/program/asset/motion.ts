import { schemas, readFields, choice } from '../syntax/modelReader';
import { docsHint } from '../../source/suggest';
import type { SourceSpan } from '../../source/contract';
import type { ProgramExpr } from '../syntax/contract';
import type {
  AssetCombatOpDecl,
  AssetCueDecl,
  AssetCurveDecl,
  AssetCurveName,
  AssetExpressionSlotTrackDecl,
  AssetGaitDecl,
  AssetKeyframeDecl,
  AssetMotionDecl,
  AssetMotionIkDecl,
  AssetMotionLayerDecl,
  AssetPoseDecl,
  AssetModulePoseDecl,
  AssetPoseEntryDecl,
  AssetPoseKeyDecl,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetSecondaryDecl,
  AssetTrackBindingDecl,
  AssetTrackBindingEntryDecl,
  AssetTrackDecl,
  AssetTracksDecl,
  AssetWaveArgDecl,
  AssetWaveBindingDecl,
} from './contract';
import { join, readBraced, readProperty, type AssetReader, type Token } from './parserSupport';
import {
  readChannelName,
  readCombatOp,
  readCue,
  readExpressionTrack,
  readMotionIk,
  readSecondary,
  readTargetPath,
} from './motionStmt';

const readCurveArgs = (
  reader: AssetReader,
): { args: readonly ProgramExpr[]; end: SourceSpan | null } => {
  if (!reader.match('(')) return { args: Object.freeze([]), end: null };
  const args: ProgramExpr[] = [];
  if (!reader.check(')')) {
    do {
      args.push(reader.expression());
    } while (reader.match(','));
  }
  const close = reader.expect(')', 'Expected ) to close curve parameters.');
  return { args: Object.freeze(args), end: close.span };
};

const readOptionalCurve = (
  reader: AssetReader,
  fallbackSpan: SourceSpan,
  required: boolean,
): AssetCurveDecl => {
  const current = reader.current();
  if (
    current.kind === 'identifier' &&
    (required || schemas.curve.fields.name.type.values.some((name) => name === current.value))
  ) {
    const token = reader.take();
    const { args, end } = readCurveArgs(reader);
    return Object.freeze({
      kind: 'curve',
      name: choice(reader, schemas.curve, 'name', token),
      args,
      span: join(token.span, end ?? token.span),
    });
  }
  if (required) {
    reader.failSpan(
      'asset.missing-interpolation',
      'Every motion key must declare an explicit curve or interpolation.',
      fallbackSpan,
      docsHint('animation'),
    );
  }
  return Object.freeze({
    kind: 'curve',
    name: 'smooth',
    args: Object.freeze([]),
    span: fallbackSpan,
  });
};

const keyInterpolation = (name: AssetCurveName): AssetKeyframeDecl['interpolation'] => {
  if (name === 'step') return 'step';
  if (name === 'catmullrom') return 'catmullrom';
  return 'linear';
};

const readKeyframe = (reader: AssetReader): AssetKeyframeDecl => {
  const keyStart = reader.expectWord('key', 'Tracks contain key declarations.');
  const time = reader.expression();
  reader.expect('=', 'Expected = in a key declaration.');
  const value = reader.expression();
  const curve = readOptionalCurve(reader, value.span, true);
  reader.finish();
  return Object.freeze({
    kind: 'keyframe',
    time,
    value,
    interpolation: keyInterpolation(curve.name),
    curve,
    span: join(keyStart.span, curve.span),
  });
};

const readTrack = (reader: AssetReader): AssetTrackDecl => {
  const start = reader.expectWord('track', 'Expected track.');
  const target = readTargetPath(reader, 'Expected a track target.');
  reader.expect('.', 'Tracks require .position, .rotation, or .scale.');
  const property = readChannelName(reader, 'track');
  const keyframes: AssetKeyframeDecl[] = [];
  const close = readBraced(reader, 'a track', () => {
    keyframes.push(readKeyframe(reader));
  });
  return Object.freeze({
    kind: 'track',
    target,
    property,
    keyframes: Object.freeze(keyframes),
    span: join(start.span, close.span),
  });
};

export const parseTracks = (reader: AssetReader, exported: boolean): AssetTracksDecl => {
  const start = reader.expectWord('tracks', 'Expected tracks.');
  const id = reader.id('Expected tracks name.');
  const tracks: AssetTrackDecl[] = [];
  const close = readBraced(reader, 'tracks', () => {
    tracks.push(readTrack(reader));
  });
  return Object.freeze({
    kind: 'tracks',
    exported,
    id: id.value,
    tracks: Object.freeze(tracks),
    span: join(start.span, close.span),
  });
};

const readTrackBinding = (reader: AssetReader): AssetTrackBindingDecl => {
  const start = reader.expectWord('bind', 'Expected bind.');
  const tracks = reader.qualified('Expected tracks name.');
  const entries: AssetTrackBindingEntryDecl[] = [];
  const close = readBraced(reader, 'track binding', () => {
    const slot = reader.id('Expected track slot name.');
    reader.expect('=', 'Expected = in track binding.');
    const target = readTargetPath(reader, 'Expected a target joint name.');
    const endSpan = reader.prevSpan();
    reader.finish();
    entries.push(Object.freeze({ slot: slot.value, target, span: join(slot.span, endSpan) }));
  });
  return Object.freeze({
    kind: 'track-binding',
    tracks,
    entries: Object.freeze(entries),
    span: join(start.span, close.span),
  });
};

const readWaveArgs = (reader: AssetReader): AssetWaveArgDecl[] => {
  const args: AssetWaveArgDecl[] = [];
  if (!reader.check(')')) {
    do {
      if (reader.assignment()) {
        const name = reader.id('Expected wave parameter name.');
        reader.expect('=', 'Expected =.');
        const value = reader.expression();
        args.push(Object.freeze({ name: name.value, value, span: join(name.span, value.span) }));
      } else {
        const value = reader.expression();
        args.push(Object.freeze({ name: null, value, span: value.span }));
      }
    } while (reader.match(','));
  }
  reader.expect(')', 'Expected ) to close wave arguments.');
  return args;
};

const invalidWaveCall = (reader: AssetReader, start: SourceSpan): never => {
  let end = start;
  while (!reader.end() && !reader.check(';') && !reader.check('}')) {
    end = reader.take().span;
  }
  reader.failSpan(
    'asset.invalid-property',
    `Expected a wave call to one of ${schemas.wave.fields.kind.type.values.join(', ')}.`,
    join(start, end),
    docsHint('animation'),
  );
  return reader.abort();
};

const readWaveBinding = (reader: AssetReader): AssetWaveBindingDecl => {
  const start = reader.expectWord('wave', 'Expected wave.');
  const target = readTargetPath(reader, 'Expected a joint target for wave.');
  reader.expect('.', 'Wave target requires .position, .rotation, or .scale.');
  const property = readChannelName(reader, 'wave');
  let axis: 'x' | 'y' | 'z' = 'x';
  if (reader.match('.')) {
    const axisTok = reader.id('Expected wave axis x, y, or z.');
    axis = choice(reader, schemas.wave, 'axis', axisTok);
  }
  reader.expect('=', 'Expected = in wave declaration.');
  const first = reader.current();
  if (first.kind !== 'identifier') {
    return invalidWaveCall(reader, first.span);
  }
  reader.take();
  if (!reader.match('(')) return invalidWaveCall(reader, first.span);
  const args = readWaveArgs(reader);
  const scale = reader.match('*') ? reader.expression() : null;
  const endSpan = scale?.span ?? reader.prevSpan();
  reader.finish();
  return Object.freeze({
    kind: 'wave-binding',
    target,
    property,
    axis,
    waveKind: choice(reader, schemas.wave, 'kind', {
      value: first.value,
      span: join(first.span, endSpan),
    }),
    args: Object.freeze(args),
    scale,
    span: join(start.span, endSpan),
  });
};

export const readPoseEntry = (reader: AssetReader): AssetPoseEntryDecl => {
  const start = reader.current();
  const target = readTargetPath(reader, 'Expected joint name in pose.');
  reader.expect('.', 'Pose entries require .position, .rotation, or .scale.');
  const property = readChannelName(reader, 'pose');
  reader.expect('=', 'Expected = in pose entry.');
  const value = reader.expression();
  reader.finish();
  return Object.freeze({ target, property, value, span: join(start.span, value.span) });
};

const readRig = (reader: AssetReader) => {
  reader.expect(':', 'Expected : <rig-contract>.');
  return reader.qualified('Expected rig contract name.');
};

export function readPose(reader: AssetReader, scope: 'module'): AssetModulePoseDecl;
export function readPose(reader: AssetReader, scope: 'motion'): AssetPoseDecl;
export function readPose(reader: AssetReader, scope: 'module' | 'motion') {
  const start = reader.expectWord('pose', 'Expected pose.');
  const id = reader.id('Expected pose name.');
  const rig = scope === 'module' ? readRig(reader) : undefined;
  const entries: AssetPoseEntryDecl[] = [];
  const close = readBraced(reader, 'a pose', () => {
    entries.push(readPoseEntry(reader));
  });
  const pose = {
    kind: 'pose' as const,
    id: id.value,
    entries: Object.freeze(entries),
    span: join(start.span, close.span),
  };
  return Object.freeze(rig ? { ...pose, rig, exported: false as const } : pose);
}

const readPoseKey = (reader: AssetReader): AssetPoseKeyDecl => {
  const start = reader.expectWord('at', 'Expected at.');
  const time = reader.expression();
  reader.expectWord('pose', 'Expected pose after at <time>.');
  const poseId = reader.id('Expected pose identifier.');
  const curve = readOptionalCurve(reader, poseId.span, false);
  reader.finish();
  return Object.freeze({
    kind: 'pose-key',
    time,
    poseId: poseId.value,
    curve,
    span: join(start.span, curve.span),
  });
};

interface LayerBodyState {
  readonly properties: AssetPropertyDecl[];
  readonly tracks: AssetTrackDecl[];
  readonly trackBindings: AssetTrackBindingDecl[];
  readonly waves: AssetWaveBindingDecl[];
  readonly poseKeys: AssetPoseKeyDecl[];
  readonly gaitProps: AssetPropertyDecl[];
  gait: Pick<AssetGaitDecl, 'kind' | 'span'> | null;
}

const readGait = (reader: AssetReader, state: LayerBodyState, header: Token | null): void => {
  if (state.gait) {
    reader.fail(
      'asset.duplicate-gait',
      'A layer may declare only one gait.',
      reader.current(),
      docsHint('animation'),
    );
    return reader.abort();
  }
  const start = header ?? reader.expectWord('gait', 'Expected gait.');
  const assignment = !header && reader.match('=');
  const token = header ?? reader.id('Expected gait kind.');
  const kind = token.value;
  let end = token.span;
  if (assignment) reader.finish();
  else if (!header) {
    end = readBraced(reader, 'gait', () => {
      if (reader.assignment()) state.gaitProps.push(readProperty(reader));
      else reader.scopeError('gait');
    }).span;
  }
  state.gait = { kind, span: join(start.span, end) };
};

const readLayerStatement = (reader: AssetReader, state: LayerBodyState): void => {
  if (reader.checkWord('track')) state.tracks.push(readTrack(reader));
  else if (reader.checkWord('bind')) state.trackBindings.push(readTrackBinding(reader));
  else if (reader.checkWord('wave')) state.waves.push(readWaveBinding(reader));
  else if (reader.checkWord('at')) state.poseKeys.push(readPoseKey(reader));
  else if (reader.checkWord('gait')) readGait(reader, state, null);
  else if (reader.assignment()) state.properties.push(readProperty(reader));
  else reader.scopeError('motion layer');
};

const readLayer = (reader: AssetReader): AssetMotionLayerDecl => {
  const start = reader.expectWord('layer', 'Expected layer.');
  const id = reader.id('Expected layer name.');
  const modes = schemas.layer.fields.mode.type.values;
  let mode: AssetMotionLayerDecl['mode'] = modes.find((m) => m === id.value) ?? 'base';
  const state: LayerBodyState = {
    properties: [],
    tracks: [],
    trackBindings: [],
    waves: [],
    poseKeys: [],
    gaitProps: [],
    gait: null,
  };
  if (reader.match(':')) {
    const spec = reader.id('Expected layer mode or gait kind.');
    const selected = modes.find((m) => m === spec.value);
    if (selected) mode = selected;
    else readGait(reader, state, spec);
  }
  let endSpan = id.span;
  if (reader.check('{')) {
    endSpan = readBraced(reader, 'layer', () => readLayerStatement(reader, state)).span;
  } else {
    reader.finish();
  }
  const layer = buildLayerDecl(id.value, mode, state, join(start.span, endSpan));
  readFields(reader, schemas.layer, layer.properties, id.span);
  if (layer.gait) readFields(reader, schemas.gait, layer.gait.properties, layer.gait.span);
  return layer;
};

const classifyLayerProp = (
  prop: AssetPropertyDecl,
  state: LayerBodyState,
  layerProps: AssetPropertyDecl[],
): void => {
  const isGaitScoped = Object.hasOwn(schemas.gait.fields, prop.name) || state.gait !== null;
  if (!isGaitScoped || Object.hasOwn(schemas.layer.fields, prop.name)) {
    layerProps.push(prop);
    return;
  }
  state.gaitProps.push(prop);
};

const buildLayerDecl = (
  id: string,
  mode: AssetMotionLayerDecl['mode'],
  state: LayerBodyState,
  span: SourceSpan,
): AssetMotionLayerDecl => {
  const layerProps: AssetPropertyDecl[] = [];
  for (const prop of state.properties) classifyLayerProp(prop, state, layerProps);
  const gait: AssetGaitDecl | null =
    state.gait === null
      ? null
      : Object.freeze({
          ...state.gait,
          properties: Object.freeze(state.gaitProps),
        });
  if (state.gait === null) layerProps.push(...state.gaitProps);
  return Object.freeze({
    kind: 'layer',
    id,
    mode,
    properties: Object.freeze(layerProps),
    gait,
    tracks: Object.freeze(state.tracks),
    ...(state.trackBindings.length > 0
      ? { trackBindings: Object.freeze(state.trackBindings) }
      : {}),
    waves: Object.freeze(state.waves),
    poseKeys: Object.freeze(state.poseKeys),
    span,
  });
};

interface MotionParseState {
  readonly requiredJoints: AssetQualifiedName[];
  readonly properties: AssetPropertyDecl[];
  readonly tracks: AssetTrackDecl[];
  readonly trackBindings: AssetTrackBindingDecl[];
  readonly expressions: AssetExpressionSlotTrackDecl[];
  readonly layers: AssetMotionLayerDecl[];
  readonly waves: AssetWaveBindingDecl[];
  readonly poses: AssetPoseDecl[];
  readonly poseKeys: AssetPoseKeyDecl[];
  readonly iks: AssetMotionIkDecl[];
  readonly secondaries: AssetSecondaryDecl[];
  readonly combatOps: AssetCombatOpDecl[];
  readonly cues: AssetCueDecl[];
}

const readMotionStatement = (reader: AssetReader, state: MotionParseState): void => {
  if (reader.checkWord('track')) state.tracks.push(readTrack(reader));
  else if (reader.checkWord('bind')) state.trackBindings.push(readTrackBinding(reader));
  else if (reader.checkWord('requires')) {
    reader.take();
    reader.expectWord('joint', 'Expected joint after requires.');
    state.requiredJoints.push(reader.qualified('Expected a required rig joint.'));
    reader.finish();
  } else if (reader.checkWord('expression')) state.expressions.push(readExpressionTrack(reader));
  else if (reader.checkWord('layer')) state.layers.push(readLayer(reader));
  else if (reader.checkWord('wave')) state.waves.push(readWaveBinding(reader));
  else if (reader.checkWord('pose')) state.poses.push(readPose(reader, 'motion'));
  else if (reader.checkWord('at')) state.poseKeys.push(readPoseKey(reader));
  else if (reader.checkWord('ik')) state.iks.push(readMotionIk(reader));
  else if (reader.checkWord('secondary')) state.secondaries.push(readSecondary(reader));
  else if (reader.checkWord('squash')) state.combatOps.push(readCombatOp(reader, 'squash'));
  else if (reader.checkWord('smear')) state.combatOps.push(readCombatOp(reader, 'smear'));
  else if (reader.checkWord('hitstop')) state.combatOps.push(readCombatOp(reader, 'hitstop'));
  else if (reader.checkWord('recoil')) state.combatOps.push(readCombatOp(reader, 'recoil'));
  else if (reader.checkWord('cue')) state.cues.push(readCue(reader));
  else if (reader.assignment()) state.properties.push(readProperty(reader));
  else reader.scopeError('motion');
};

export const parseMotion = (reader: AssetReader, exported: boolean): AssetMotionDecl => {
  const start = reader.expectWord('motion', 'Expected motion.');
  const id = reader.id('Expected motion name.');
  const rig = readRig(reader);
  const state: MotionParseState = {
    requiredJoints: [],
    properties: [],
    tracks: [],
    trackBindings: [],
    expressions: [],
    layers: [],
    waves: [],
    poses: [],
    poseKeys: [],
    iks: [],
    secondaries: [],
    combatOps: [],
    cues: [],
  };
  const close = readBraced(reader, 'a motion', () => readMotionStatement(reader, state));
  readFields(
    reader,
    schemas.motion,
    state.properties,
    id.span,
    'invalid-motion-property',
    'duplicate-motion-property',
  );
  return Object.freeze({
    kind: 'motion',
    ...(state.requiredJoints.length && {
      requiredJoints: Object.freeze(state.requiredJoints),
    }),
    exported,
    id: id.value,
    rig,
    properties: Object.freeze(state.properties),
    tracks: Object.freeze(state.tracks),
    ...(state.trackBindings.length > 0
      ? { trackBindings: Object.freeze(state.trackBindings) }
      : {}),
    ...(state.expressions.length > 0 ? { expressions: Object.freeze(state.expressions) } : {}),
    layers: Object.freeze(state.layers),
    waves: Object.freeze(state.waves),
    poses: Object.freeze(state.poses),
    poseKeys: Object.freeze(state.poseKeys),
    iks: Object.freeze(state.iks),
    secondaries: Object.freeze(state.secondaries),
    combatOps: Object.freeze(state.combatOps),
    cues: Object.freeze(state.cues),
    span: join(start.span, close.span),
  });
};
