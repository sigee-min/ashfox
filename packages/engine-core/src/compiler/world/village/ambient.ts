import type { WorldAmbienceWire } from '../../../../../../packages/library/sdk/spec/ambience';
import type { WorldAmbientEmitter } from '../../../../../../packages/library/sdk/spec/worldManifest';
import { collectAudioAmbience, type AmbienceCollectInput } from './ambientAudio';
import type { LitBuilding } from './ambientShared';
import { collectVisualAmbientEmitters, type AmbientCollectContext } from './ambientVisual';

export type { AmbientCollectContext, AmbienceCollectInput, LitBuilding };

/** Collects deterministic, chunk-capped visual ambient VFX emitters from resolved rules. */
export const collectAmbientEmitters = (
  ctx: AmbientCollectContext,
): readonly WorldAmbientEmitter[] => collectVisualAmbientEmitters(ctx);

/** Collects deterministic, fail-closed world audio ambience emitters, enclosures, beds, and presets. */
export const collectWorldAmbience = (input: AmbienceCollectInput): WorldAmbienceWire =>
  collectAudioAmbience(input);
