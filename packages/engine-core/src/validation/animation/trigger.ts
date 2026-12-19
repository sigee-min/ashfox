import type { AnimationEffect, AnimationTriggerTrack } from '../../model';
import { isNonEmptyString } from '../shared/value';
import {
  isValidMolang,
  validateKeyedEntries,
  validateOrderedKeys,
  type ClipValidationContext,
} from './value';

const isEffect = (value: unknown): value is AnimationEffect =>
  typeof value === 'object' &&
  value !== null &&
  'effect' in value &&
  typeof value.effect === 'string';

const validateEffect = (
  effect: AnimationEffect,
  ep: string,
  triggerType: AnimationTriggerTrack['type'],
  { clip, document, add }: ClipValidationContext,
): void => {
  if (!isNonEmptyString(effect.effect)) {
    add({
      code: 'animation.invalid_effect',
      severity: 'error',
      message: `${triggerType} effects require a non-empty effect identifier.`,
      path: `${ep}.effect`,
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
        path: `${ep}.locatorId`,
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
      path: `${ep}.preEffectScript.source`,
      clipIds: [clip.id],
    });
  }
};

export const validateTriggerTracks = (context: ClipValidationContext): void => {
  const { clip, add } = context;
  validateKeyedEntries(
    clip.triggers,
    'triggers',
    'Animation trigger',
    context,
    (trigger, triggerPath) => {
      if (!['sound', 'particle', 'timeline'].includes(trigger.type)) {
        add({
          code: 'animation.invalid_effect',
          severity: 'error',
          message: 'Trigger type must be sound, particle, or timeline.',
          path: `${triggerPath}.type`,
          clipIds: [clip.id],
        });
      }
      const keys: readonly AnimationTriggerTrack['keys'][number][] = trigger.keys;
      validateOrderedKeys(
        keys,
        triggerPath,
        'Animation trigger tracks require at least one keyframe.',
        'Trigger',
        context,
        (keyframe, keyPath) => {
          const path = `${keyPath}.value`;
          const { value } = keyframe;
          if (trigger.type === 'timeline') {
            const values = Array.isArray(value) ? value : [value];
            if (values.length === 0 || values.some((entry) => !isNonEmptyString(entry))) {
              add({
                code: 'animation.invalid_effect',
                severity: 'error',
                message: 'Timeline triggers require one or more non-empty expressions.',
                path,
                clipIds: [clip.id],
              });
            }
            return;
          }
          const effects =
            Array.isArray(value) && value.every(isEffect) ? value : isEffect(value) ? [value] : [];
          if (effects.length === 0) {
            add({
              code: 'animation.invalid_effect',
              severity: 'error',
              message: `${trigger.type} triggers require a structured effect value.`,
              path,
              clipIds: [clip.id],
            });
            return;
          }
          effects.forEach((effect, i) =>
            validateEffect(
              effect,
              `${path}${effects.length > 1 ? `[${i}]` : ''}`,
              trigger.type,
              context,
            ),
          );
        },
      );
    },
  );
};
