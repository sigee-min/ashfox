/**
 * Public entry of the gameplay kit (contract §4.8). Games import this file only (never
 * `platform/` or `three`); the kit re-exports the platform pieces games need. Kit module
 * files import specific kit files, never this one.
 */

export { defineGame } from './define.js';
export { LAYER } from '../platform/physics.js';
export { createMachine } from '../platform/machine.js';
export * as math from './util/math.js';
export { fmt } from './util/text.js';
export {
  obj,
  num,
  int,
  str,
  bool,
  enumOf,
  ref,
  list,
  map,
  range,
  opt,
  cand,
  fn,
} from './schema.js';
export { registerBrain } from './ai/brain.js';
export { registerExecutor } from './hero/abilities.js';
export { registerRule } from './flow/rules.js';
export { registerAction } from './flow/phases.js';
export { registerWidget } from './ui/registry.js';
export { KIT_MODULES } from './modules.js';

// Additive (tooling and conformance tests): reference collection and layout resolution.
export { collectRefs } from './lint.js';
export { resolveLayout } from './world/layout.js';
export { allowBrainKeys } from './ecs/unitSchema.js';
