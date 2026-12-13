import { deriveTimeStages } from '../../engine-core/src/compiler/world/atmoLook';
import type { AshfoxWorldStateMeta } from '../../library/sdk/three/adapters/v185';
import type { WorldObservationPayload } from './observation/contract';

type CaptureStages = Pick<
  AshfoxWorldStateMeta,
  'defaultStage' | 'timeStages' | 'urbanStageLighting'
>;

export function captureWorldState<T extends CaptureStages>(
  state: T,
  look: WorldObservationPayload['resolvedLook'],
) {
  return look
    ? {
        ...state,
        defaultStage: look.anchorStage,
        timeStages: deriveTimeStages(look, state.urbanStageLighting),
      }
    : state;
}
