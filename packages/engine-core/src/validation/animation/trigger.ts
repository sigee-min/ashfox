import type { AnimationEffect, AnimationTriggerTrack } from '../../model';
import { isNonEmptyString } from '../shared/value';
import {
  isValidMolang,
  validateKeyedEntries,
  validateOrderedKeys,
  type ClipValidationContext,
} from './value';

const isAnimationEffectValue = (value: unknown): value is AnimationEffect =>
  typeof value === 'object' &&
  value !== null &&
  'effect' in value &&
  typeof value.effect === 'string';

const isAnimationEffectArrayValue = (value: unknown): value is readonly AnimationEffect[] =>
  Array.isArray(value) && value.every((entry) => isAnimationEffectValue(entry));

const validateEffect = (
  effect: AnimationEffect,
  path: string,
  trigger: AnimationTriggerTrack,
  context: ClipValidationContext,
): void => {
  const { clip, document, add } = context;
  if (!isNonEmptyString(effect.effect)) {
    add({
      code: 'animation.invalid_effect',
      severity: 'error',
      message: `${trigger.type} effects require a non-empty effect identifier.`,
      path: `${path}.effect`,
      clipIds: [clip.id],
    });
  }
  if (effect.locatorId !== undefined) {
    const locator = document.scene.nodes[effect.locatorId];
    if (!isNonEmptyString(effect.locatorId) || !locator || locator.kind !== 'locator') {
      add({
        code: 'animation.invalid_effect',
        severity: 'error',
        message: `Effect locator "${effect.locatorId}" does not resolve to a locator node.`,
        path: `${path}.locatorId`,
        entityIds: [effect.locatorId],
        clipIds: [clip.id],
      });
    }
  }
  if (effect.preEffectScript && !isValidMolang(effect.preEffectScript)) {
    add({
      code: 'animation.invalid_effect',
      severity: 'error',
      message: 'Effect pre-script Molang expressions must be non-empty.',
      path: `${path}.preEffectScript.source`,
      clipIds: [clip.id],
    });
  }
};

const validateTriggerValue = (
  trigger: AnimationTriggerTrack,
  value: unknown,
  path: string,
  context: ClipValidationContext,
): void => {
  if (trigger.type === 'timeline') {
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0 || values.some((entry) => !isNonEmptyString(entry))) {
      context.add({
        code: 'animation.invalid_effect',
        severity: 'error',
        message: 'Timeline triggers require one or more non-empty expressions.',
        path,
        clipIds: [context.clip.id],
      });
    }
    return;
  }
  const effects = isAnimationEffectArrayValue(value)
    ? value
    : isAnimationEffectValue(value)
      ? [value]
      : [];
  if (effects.length === 0) {
    context.add({
      code: 'animation.invalid_effect',
      severity: 'error',
      message: `${trigger.type} triggers require a structured effect value.`,
      path,
      clipIds: [context.clip.id],
    });
    return;
  }
  effects.forEach((effect, index) =>
    validateEffect(effect, `${path}${effects.length > 1 ? `[${index}]` : ''}`, trigger, context),
  );
};

export const validateTriggerTracks = (context: ClipValidationContext): void => {
  validateKeyedEntries(
    context.clip.triggers,
    'triggers',
    'Animation trigger',
    context,
    (trigger, triggerPath) => {
      if (!['sound', 'particle', 'timeline'].includes(trigger.type)) {
        context.add({
          code: 'animation.invalid_effect',
          severity: 'error',
          message: 'Trigger type must be sound, particle, or timeline.',
          path: `${triggerPath}.type`,
          clipIds: [context.clip.id],
        });
      }
      const keys: readonly AnimationTriggerTrack['keys'][number][] = trigger.keys;
      validateOrderedKeys(
        keys,
        triggerPath,
        'Animation trigger tracks require at least one keyframe.',
        'Trigger',
        context,
        (keyframe, keyPath) =>
          validateTriggerValue(trigger, keyframe.value, `${keyPath}.value`, context),
      );
    },
  );
};
