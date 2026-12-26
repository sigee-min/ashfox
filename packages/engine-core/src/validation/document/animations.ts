import { isTravelCurve } from '../../../../library/sdk/language/motion';
import { MOTION_PURPOSES, TIMELINE_SEMANTICS } from '../../../../library/sdk/language/motion';
import {
  closedRecord,
  expectArray,
  expectBoolean,
  expectFiniteNumber,
  expectLiteral,
  expectString,
  expectStringArray,
  hasOwn,
  reject,
  validateRecordMap,
  type ContractContext,
} from './shared';

const validateMolang = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(value, path, ['kind', 'source'], [], context);
  if (!record) return;
  expectLiteral(record.kind, ['molang'], `${path}.kind`, context);
  expectString(record.source, `${path}.source`, context);
};

const validateAnimationScalar = (value: unknown, path: string, context: ContractContext): void => {
  if (typeof value === 'number') expectFiniteNumber(value, path, context);
  else validateMolang(value, path, context);
};

const validateAnimationVec3 = (value: unknown, path: string, context: ContractContext): void => {
  const values = expectArray(value, path, context);
  if (!values) return;
  if (values.length !== 3) reject(context, path, `${path} must contain exactly 3 components.`);
  values.forEach((entry, i) => validateAnimationScalar(entry, `${path}[${i}]`, context));
};

const validateAnimationEffect = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(
    value,
    path,
    ['effect'],
    ['locatorId', 'preEffectScript', 'bindToActor'],
    context,
  );
  if (!record) return;
  expectString(record.effect, `${path}.effect`, context);
  if (hasOwn(record, 'locatorId')) expectString(record.locatorId, `${path}.locatorId`, context);
  if (hasOwn(record, 'preEffectScript')) {
    validateMolang(record.preEffectScript, `${path}.preEffectScript`, context);
  }
  if (hasOwn(record, 'bindToActor')) {
    expectBoolean(record.bindToActor, `${path}.bindToActor`, context);
  }
};

const validateChannel = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(
    value,
    path,
    ['id', 'targetNodeId', 'property', 'keys'],
    ['rotationSpace'],
    context,
  );
  if (!record) return;
  expectString(record.id, `${path}.id`, context);
  expectString(record.targetNodeId, `${path}.targetNodeId`, context);
  expectLiteral(record.property, ['position', 'rotation', 'scale'], `${path}.property`, context);
  if (hasOwn(record, 'rotationSpace')) {
    expectLiteral(record.rotationSpace, ['bone', 'entity'], `${path}.rotationSpace`, context);
  }
  expectArray(record.keys, `${path}.keys`, context)?.forEach((entry, i) => {
    const kp = `${path}.keys[${i}]`;
    const kf = closedRecord(
      entry,
      kp,
      ['id', 'timeSeconds', 'value', 'interpolation'],
      ['quaternion', 'preValue', 'postValue', 'easing'],
      context,
    );
    if (!kf) return;
    expectString(kf.id, `${kp}.id`, context);
    expectFiniteNumber(kf.timeSeconds, `${kp}.timeSeconds`, context);
    validateAnimationVec3(kf.value, `${kp}.value`, context);
    if (hasOwn(kf, 'quaternion')) {
      const q = expectArray(kf.quaternion, `${kp}.quaternion`, context);
      if (q && q.length !== 4) {
        reject(context, `${kp}.quaternion`, `${kp}.quaternion must have 4 numbers.`);
      }
      q?.forEach((e, j) => expectFiniteNumber(e, `${kp}.quaternion[${j}]`, context));
    }
    expectLiteral(
      kf.interpolation,
      ['linear', 'step', 'catmullrom'],
      `${kp}.interpolation`,
      context,
    );
    if (hasOwn(kf, 'preValue')) validateAnimationVec3(kf.preValue, `${kp}.preValue`, context);
    if (hasOwn(kf, 'postValue')) validateAnimationVec3(kf.postValue, `${kp}.postValue`, context);
    if (hasOwn(kf, 'easing')) {
      const ep = `${kp}.easing`;
      const e = closedRecord(kf.easing, ep, ['type'], ['arguments'], context);
      if (e) {
        expectString(e.type, `${ep}.type`, context);
        if (hasOwn(e, 'arguments')) {
          expectArray(e.arguments, `${ep}.arguments`, context)?.forEach((a, j) =>
            validateAnimationScalar(a, `${ep}.arguments[${j}]`, context),
          );
        }
      }
    }
  });
};

const validateTriggerTrack = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(value, path, ['id', 'type', 'keys'], [], context);
  if (!record) return;
  expectString(record.id, `${path}.id`, context);
  const typeValid = expectLiteral(
    record.type,
    ['sound', 'particle', 'timeline'],
    `${path}.type`,
    context,
  );
  expectArray(record.keys, `${path}.keys`, context)?.forEach((entry, i) => {
    const kp = `${path}.keys[${i}]`;
    const key = closedRecord(entry, kp, ['id', 'timeSeconds', 'value'], [], context);
    if (!key) return;
    expectString(key.id, `${kp}.id`, context);
    expectFiniteNumber(key.timeSeconds, `${kp}.timeSeconds`, context);
    if (!typeValid) return;
    if (record.type === 'timeline') {
      if (typeof key.value !== 'string') expectStringArray(key.value, `${kp}.value`, context);
    } else if (Array.isArray(key.value)) {
      expectArray(key.value, `${kp}.value`, context)?.forEach((e, j) =>
        validateAnimationEffect(e, `${kp}.value[${j}]`, context),
      );
    } else {
      validateAnimationEffect(key.value, `${kp}.value`, context);
    }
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
      ['id', 'name', 'durationSeconds', 'fps', 'loop', 'channels', 'triggers'],
      [
        'startDelay',
        'loopDelay',
        'animationTimeUpdate',
        'blendWeight',
        'overridePreviousAnimation',
        'cues',
        'travel',
        'purpose',
        'actions',
      ],
      context,
    );
    if (!record) return;
    expectString(record.id, `${path}.id`, context);
    expectString(record.name, `${path}.name`, context);
    expectFiniteNumber(record.durationSeconds, `${path}.durationSeconds`, context);
    expectFiniteNumber(record.fps, `${path}.fps`, context);
    if (hasOwn(record, 'actions')) expectStringArray(record.actions, `${path}.actions`, context);
    if (hasOwn(record, 'purpose'))
      expectLiteral(record.purpose, MOTION_PURPOSES, `${path}.purpose`, context);
    expectLiteral(record.loop, ['once', 'loop', 'hold_on_last_frame'], `${path}.loop`, context);
    for (const key of ['startDelay', 'loopDelay', 'animationTimeUpdate'] as const) {
      if (hasOwn(record, key)) validateMolang(record[key], `${path}.${key}`, context);
    }
    if (hasOwn(record, 'blendWeight')) {
      validateAnimationScalar(record.blendWeight, `${path}.blendWeight`, context);
    }
    if (hasOwn(record, 'overridePreviousAnimation')) {
      expectBoolean(record.overridePreviousAnimation, `${path}.overridePreviousAnimation`, context);
    }
    validateRecordMap(record.channels, `${path}.channels`, context, (e, p) =>
      validateChannel(e, p, context),
    );
    validateRecordMap(record.triggers, `${path}.triggers`, context, (e, p) =>
      validateTriggerTrack(e, p, context),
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
