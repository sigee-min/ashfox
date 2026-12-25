import { WORLD_VILLAGE_CENTERS } from '../../../../library/sdk/language/world';
import type { VillageDressingLevel as WorldVillageDressing } from '../../settings/contract';
import type { SourceSpan } from '../source/contract';
import type { WaterFoamStyle, WaterPresetId } from '../../../../../packages/library/sdk/spec/water';

export {
  WORLD_ROAD_SURFACES,
  type WorldRoadSurface,
} from '../../../../library/sdk/spec/roadSurfaces';

export { WORLD_VILLAGE_CENTERS };
export type { WorldVillageDressing };

export { WORLD_SETTLEMENT_PALETTES } from '../../../../library/sdk/language/world';
export interface WorldWaterOverrideSpec {
  readonly preset?: WaterPresetId;
  readonly clarity?: number;
  readonly refractionStrength?: number;
  readonly causticStrength?: number;
  readonly foamStyle?: WaterFoamStyle;
  readonly foamStrength?: number;
  readonly foamBandWidthM?: number;
  readonly foamPersistenceS?: number;
  readonly waveLengthM?: number;
  readonly waveAmplitudeM?: number;
  readonly waveSteepness?: number;
  readonly rippleSlope?: number;
  readonly flowSpeedMps?: number;
  readonly ggxRoughness?: number;
  readonly minSurfaceAlpha?: number;
  readonly span: SourceSpan;
}
