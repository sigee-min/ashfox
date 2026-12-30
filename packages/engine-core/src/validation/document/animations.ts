import {
  isTravelCurve,
  MOTION_PURPOSES,
  TIMELINE_SEMANTICS,
} from '../../../../library/sdk/language/motion';
import {
  closedRecord,
  expectArray,
  expectFiniteNumber,
  expectLiteral,
  expectNumericTuple,
  expectString,
  expectStringArray,
  hasOwn,
  reject,
  validateRecordMap,
  type ContractContext,
} from './shared';

const validateChannel = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(value, path, ['id', 'targetNodeId', 'property', 'keys'], [], context);
  if (!record) return;
  expectString(record.id, `${path}.id`, context);
  expectString(record.targetNodeId, `${path}.targetNodeId`, context);
  expectLiteral(record.property, ['position', 'rotation', 'scale'], `${path}.property`, context);
  expectArray(record.keys, `${path}.keys`, context)?.forEach((entry, i) => {
    const kp = `${path}.keys[${i}]`;
    const kf = closedRecord(
      entry,
      kp,
      ['id', 'timeSeconds', 'value', 'interpolation'],
      ['quaternion'],
      context,
    );
    if (!kf) return;
    expectString(kf.id, `${kp}.id`, context);
    expectFiniteNumber(kf.timeSeconds, `${kp}.timeSeconds`, context);
    expectNumericTuple(kf.value, 3, `${kp}.value`, context);
    if (hasOwn(kf, 'quaternion')) expectNumericTuple(kf.quaternion, 4, `${kp}.quaternion`, context);
    expectLiteral(
      kf.interpolation,
      ['linear', 'step', 'catmullrom'],
      `${kp}.interpolation`,
      context,
    );
  });
};

const validateCue = (
  cueEntry: unknown,
  cp: string,
  durationSeconds: unknown,
  ids: Set<string>,
  context: ContractContext,
): void => {
  const cue = closedRecord(
    cueEntry,
    cp,
    ['kind', 'time', 'name', 'semantic', 'eventId'],
    ['endTime', 'anchor', 'payload', 'foot'],
    context,
  );
  if (!cue) return;
  expectLiteral(cue.kind, ['sound', 'vfx', 'event'], `${cp}.kind`, context);
  expectFiniteNumber(cue.time, `${cp}.time`, context);
  expectString(cue.name, `${cp}.name`, context);
  if (hasOwn(cue, 'endTime')) expectFiniteNumber(cue.endTime, `${cp}.endTime`, context);
  expectLiteral(cue.semantic, TIMELINE_SEMANTICS, `${cp}.semantic`, context);
  if (typeof cue.eventId !== 'string' || !cue.eventId || ids.has(cue.eventId))
    reject(context, cp, `${cp} requires a unique event ID.`);
  else ids.add(cue.eventId);
  for (const key of ['anchor', 'foot'])
    if (hasOwn(cue, key)) expectString(cue[key], `${cp}.${key}`, context);
  if (typeof cue.time === 'number' && typeof durationSeconds === 'number') {
    const end = typeof cue.endTime === 'number' ? cue.endTime : cue.time;
    if (cue.time < 0 || (hasOwn(cue, 'endTime') && end <= cue.time) || end > durationSeconds) {
      reject(context, cp, `${cp} must satisfy 0 <= time < endTime <= durationSeconds.`);
    }
  }
  if (hasOwn(cue, 'payload')) {
    validateRecordMap(cue.payload, `${cp}.payload`, context, (e, ep) => {
      if (typeof e !== 'string' && typeof e !== 'boolean') expectFiniteNumber(e, ep, context);
    });
  }
};

export const validateAnimations = (value: unknown, context: ContractContext): void => {
  validateRecordMap(value, 'animations', context, (entry, path) => {
    const record = closedRecord(
      entry,
      path,
      ['id', 'name', 'durationSeconds', 'fps', 'loop', 'channels'],
      ['cues', 'travel', 'purpose', 'actions', 'motionSet'],
      context,
    );
    if (!record) return;
    expectString(record.id, `${path}.id`, context);
    expectString(record.name, `${path}.name`, context);
    expectFiniteNumber(record.durationSeconds, `${path}.durationSeconds`, context);
    expectFiniteNumber(record.fps, `${path}.fps`, context);
    if (
      hasOwn(record, 'motionSet') &&
      (typeof record.motionSet !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/u.test(record.motionSet))
    )
      reject(context, path, 'Invalid motion set id.');
    if (hasOwn(record, 'actions')) expectStringArray(record.actions, `${path}.actions`, context);
    if (hasOwn(record, 'purpose'))
      expectLiteral(record.purpose, MOTION_PURPOSES, `${path}.purpose`, context);
    expectLiteral(record.loop, ['once', 'loop', 'hold_on_last_frame'], `${path}.loop`, context);
    validateRecordMap(record.channels, `${path}.channels`, context, (e, p) =>
      validateChannel(e, p, context),
    );
    if (hasOwn(record, 'travel') && !isTravelCurve(record.travel, record.durationSeconds))
      reject(context, path, 'Invalid travel curve.');
    if (hasOwn(record, 'cues')) {
      const ids = new Set<string>();
      if (typeof record.durationSeconds === 'number' && record.durationSeconds <= 0)
        reject(context, path, 'Cue timelines require positive duration.');
      expectArray(record.cues, `${path}.cues`, context)?.forEach((cueEntry, i) =>
        validateCue(cueEntry, `${path}.cues[${i}]`, record.durationSeconds, ids, context),
      );
    }
  });
};
