import { choices } from '@ashfox/internal-contracts';
import { LAYER_MODES } from '../../../../../animation/contract';
import type * as Decl from '../../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../../project/program/syntax/contract';
import * as IR from '../../ir';
import * as scope from '../scope';
import * as motion from './scope';
import { buildGaitSpec } from './gait';
import * as channels from './channels';

const readDurationTime = (
  m: motion.MotionScope,
  expr: ProgramExpr,
  msg: string,
): IR.TypedMotionKey['time'] | null => {
  const sec = m.s.num(expr, 'second');
  if (sec && !motion.withinDuration(sec.value, m.duration.value))
    motion.badKey(m.s, expr.span, msg);
  return sec as IR.TypedMotionKey['time'] | null;
};

const resolvePose = (
  { s, rig, poses, modulePoses }: motion.MotionScope,
  key: Decl.AssetPoseKeyDecl,
): string => {
  const poseId = key.pose.segments.join('.');
  const local = key.pose.segments.length === 1 && !s.state.direct.has(poseId);
  const known = !local || s.state.symbols.get(poseId)?.symbol.kind === 'pose';
  const symbol = known
    ? s.resolve(key.pose, poses[poseId] ? undefined : 'pose')?.symbol
    : undefined;
  if (poses[poseId]) return poseId;
  const shared = symbol && modulePoses[symbol.key];
  if (!shared) {
    if (local) s.badProp(key.span, `Unknown pose "${poseId}" in motion or module.`);
  } else if (shared.rig !== rig.symbol.key) {
    s.badProp(key.span, `Pose "${poseId}" belongs to a different rig.`);
  } else {
    poses[poseId] = shared.pose.id === poseId ? shared.pose : { ...shared.pose, id: poseId };
  }
  return poseId;
};
export const buildPoseKeys = (
  m: motion.MotionScope,
  keys: readonly Decl.AssetPoseKeyDecl[],
): readonly IR.TypedPoseKey[] =>
  keys.flatMap((key) => {
    const poseId = resolvePose(m, key);
    const time = readDurationTime(m, key.time, 'Pose key time must lie within duration.');
    return time?.type === 'second'
      ? { time, poseId, curve: channels.lowerCurveSpec(m.s, key.curve), span: key.span }
      : [];
  });

const readLayerMask = (
  s: scope.LowerScope,
  rig: IR.TypedRigContract,
  prop: Decl.AssetPropertyDecl,
): readonly string[] => {
  const items: string[] = [];
  for (const entry of prop.value.kind === 'vector' ? prop.value.values : [prop.value]) {
    const id = scope.nameValue(entry);
    if (id === null || !rig.joints[id])
      s.issue(
        entry.span,
        'asset.motion-target',
        `Layer mask lists ${id === null ? 'a non-name entry' : `"${id}"`}; every mask entry must be a rig joint.`,
        undefined,
        id === null ? undefined : choices(id, Object.keys(rig.joints).sort()),
      );
    else items.push(id);
  }
  return items;
};
const MIRROR_MODES = ['antiphase', 'sync'] as const;
export const buildLayers = (
  m: motion.MotionScope,
  layers: readonly Decl.AssetMotionLayerDecl[],
): readonly IR.TypedMotionLayer[] =>
  layers.map((layer) => {
    const { s, rig } = m;
    const p = scope.propMap(layer.properties);
    const [modeProp, maskProp, mirrorProp] = [p.get('mode'), p.get('mask'), p.get('mirror')];
    const weight = s.scalar(p.get('weight')?.value, ['ratio']) ?? 1;
    if (weight < 0 || weight > 1)
      s.badProp(p.get('weight')?.span ?? layer.span, 'Layer weight must lie in 0..1.');
    let mode = layer.mode;
    if (modeProp) {
      const val = scope.matchName(modeProp.value, LAYER_MODES);
      if (!val) s.badProp(modeProp.span, 'Layer mode must be base, override, or additive.');
      else if (layer.mode !== 'base' && layer.mode !== val)
        s.badProp(
          modeProp.span,
          `Layer "${layer.id}" header mode ${layer.mode} conflicts with mode = ${val}.`,
        );
      else mode = val;
    }
    const mirrorMode = !mirrorProp
      ? null
      : (scope.matchName(mirrorProp.value, MIRROR_MODES) ??
        s.badProp(mirrorProp.span, 'Layer mirror must be antiphase or sync.'));
    return {
      id: layer.id,
      mode,
      weight,
      mask: maskProp ? readLayerMask(s, rig, maskProp) : null,
      mirrorMode,
      gait: layer.gait ? buildGaitSpec(m, layer.gait) : null,
      tracks: channels.collectMotionTracks(m, layer),
      waves: channels.buildWaves(s, rig, layer.waves),
      poseKeys: buildPoseKeys(m, layer.poseKeys),
    };
  });

const readExpressionEntry = (
  m: motion.MotionScope,
  entry: NonNullable<Decl.AssetMotionDecl['expressions']>[number]['entries'][number],
): IR.TypedExpressionEntry | null => {
  const msg = 'Expression key time must lie within the declared duration.';
  const startTime = readDurationTime(m, entry.startTime, msg);
  const endTime = entry.endTime ? readDurationTime(m, entry.endTime, msg) : null;
  if (!startTime || (entry.endTime && !endTime)) return null;
  if (endTime && !IR.exactLess(startTime.value, endTime.value))
    return motion.badKey(m.s, entry.span, 'Expression time range start must precede end.');
  let aperture: IR.TypedExpressionEntry['aperture'] = null;
  if (entry.aperture) {
    const [close, reopen, stagger] = [
      entry.aperture.close,
      entry.aperture.reopen,
      entry.aperture.stagger,
    ].map((expr) => readDurationTime(m, expr, msg));
    if (!close || !reopen || !stagger) return null;
    aperture = { stages: entry.aperture.stages, close, reopen, stagger };
  }
  return { aperture, startTime, endTime, variant: entry.variant, span: entry.span };
};
export const buildMotionExpressions = (
  m: motion.MotionScope,
  decl: Decl.AssetMotionDecl,
): readonly IR.TypedMotionExpression[] => {
  const slots = new Set<string>();
  return (decl.expressions ?? []).flatMap(({ slot, entries, span }) => {
    if (
      !m.s.unique(
        slots,
        slot,
        span,
        'asset.duplicate-expression-schedule',
        `A motion may define only one expression schedule for slot "${slot}".`,
      )
    )
      return [];
    return { slot, entries: entries.flatMap((entry) => readExpressionEntry(m, entry) ?? []), span };
  });
};

export const buildPose = (
  s: scope.LowerScope,
  rig: IR.TypedRigContract,
  pose: Decl.AssetPoseDecl,
): IR.TypedPose => {
  const entries: IR.TypedPoseEntry[] = [];
  const claim = channels.channelClaims(s, rig);
  for (const e of pose.entries) {
    if (!claim(e)) continue;
    const val = channels.evaluateChannelValue(s, e.property, e.value);
    if (val) entries.push({ target: e.target, property: e.property, value: val, span: e.span });
  }
  return { id: pose.id, entries };
};
export const buildModulePose = (
  s: scope.LowerScope,
  entry: scope.AssemblyEntry,
): motion.ModulePose | null => {
  const decl = entry.declaration;
  if (decl.kind !== 'pose') return null;
  const rig = scope.readRigContract(s, decl.rig)?.value;
  if (!rig) return null;
  return { rig: rig.symbol.key, pose: buildPose(s, rig, decl) };
};
