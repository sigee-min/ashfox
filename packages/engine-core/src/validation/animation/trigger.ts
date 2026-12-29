import type { AnimationEffect } from '../../model';
import { isNonEmptyString } from '../shared/value';
import {
  isValidMolang,
  validateKeyedEntries,
  validateOrderedKeys,
  type ClipValidationContext,
} from './value';

const fail = (
  ctx: ClipValidationContext,
  message: string,
  path: string,
  entityIds?: readonly string[],
): void =>
  ctx.add({
    code: 'animation.invalid_effect',
    severity: 'error',
    message,
    path,
    ...(entityIds ? { entityIds } : {}),
    clipIds: [ctx.clip.id],
  });

const validateEffect = (
  effect: AnimationEffect,
  ep: string,
  triggerType: 'sound' | 'particle',
  ctx: ClipValidationContext,
): void => {
  if (!isNonEmptyString(effect.effect))
    fail(ctx, `${triggerType} effects require a non-empty effect identifier.`, `${ep}.effect`);
  if (effect.locatorId !== undefined) {
    const locator = ctx.document.scene.nodes[effect.locatorId];
    if (!isNonEmptyString(effect.locatorId) || !locator || locator.kind !== 'locator') {
      fail(
        ctx,
        `Effect locator "${effect.locatorId}" does not resolve to a locator node.`,
        `${ep}.locatorId`,
        [effect.locatorId],
      );
    }
  }
  if (effect.preEffectScript && !isValidMolang(effect.preEffectScript)) {
    fail(
      ctx,
      'Effect pre-script Molang expressions must be non-empty.',
      `${ep}.preEffectScript.source`,
    );
  }
};

const validateEffectList = (
  effects: readonly AnimationEffect[],
  path: string,
  triggerType: 'sound' | 'particle',
  ctx: ClipValidationContext,
): void => {
  if (effects.length === 0) {
    fail(ctx, `${triggerType} triggers require a structured effect value.`, path);
    return;
  }
  effects.forEach((effect, i) =>
    validateEffect(effect, `${path}${effects.length > 1 ? `[${i}]` : ''}`, triggerType, ctx),
  );
};

export const validateTriggerTracks = (ctx: ClipValidationContext): void => {
  const empty = 'Animation trigger tracks require at least one keyframe.';
  validateKeyedEntries(ctx.clip.triggers, 'triggers', 'Animation trigger', ctx, (trigger, tp) => {
    if (trigger.type === 'timeline') {
      validateOrderedKeys(trigger.keys, tp, empty, 'Trigger', ctx, ({ value }, kp) => {
        const values = Array.isArray(value) ? value : [value];
        if (values.length === 0 || values.some((entry) => !isNonEmptyString(entry))) {
          fail(ctx, 'Timeline triggers require one or more non-empty expressions.', `${kp}.value`);
        }
      });
      return;
    }
    const triggerType = trigger.type;
    validateOrderedKeys(trigger.keys, tp, empty, 'Trigger', ctx, ({ value }, kp) =>
      validateEffectList(Array.isArray(value) ? value : [value], `${kp}.value`, triggerType, ctx),
    );
  });
};
