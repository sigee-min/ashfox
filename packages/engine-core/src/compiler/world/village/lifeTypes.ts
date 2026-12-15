import type { Vec3 } from '../../../model/identity';
import type { WorldAmbientPresetMap } from '../../../../../../packages/library/sdk/spec/ambient';
import type {
  WorldAmbientEmitter,
  WorldTimeStage,
} from '../../../../../../packages/library/sdk/spec/worldManifest';

export type Destination = 'water' | 'notices' | 'shopping' | 'rest' | 'morning' | 'midday';
export type PropSide = 'front' | 'left' | 'right' | 'back';

export interface ResidentPursuit {
  readonly groups: readonly Destination[];
  readonly activity: string;
  readonly dwellS: number;
  readonly sides: readonly PropSide[];
  readonly outward?: true;
}

export interface WorldLifeStop {
  /** Index into the loop's points. */
  readonly at: number;
  readonly activity: string;
  readonly facingDeg: number;
  readonly dwellS: number;
  /** World-space contact point on the bench seat, separate from the walkable stop. */
  readonly seat?: Vec3;
}

/** A closed walk: the last point is the first one again, and every step between is walkable. */
export interface WorldLifeLoop {
  readonly stages: readonly WorldTimeStage[];
  readonly points: readonly Vec3[];
  readonly stops: readonly WorldLifeStop[];
}

/** Someone who lives behind a real door; outside their loops' stages they are indoors. */
export interface WorldResident {
  readonly id: string;
  readonly settlement: string;
  readonly home: string;
  readonly trade: string;
  readonly carry: 'none' | 'night' | 'dusk';
  readonly speedMps: number;
  /** Showcase humanoid model this resident renders as. */
  readonly model: string;
  readonly loops: readonly WorldLifeLoop[];
}

export interface WorldAnimal {
  readonly id: string;
  readonly settlement: string;
  /** Building or farm plot whose ground the animal never leaves. */
  readonly yard: string;
  readonly species: string;
  readonly scale: number;
  readonly feed: string;
  readonly speedMps: number;
  readonly loops: readonly WorldLifeLoop[];
}

/** Birds circling above the rooftops of one settlement. */
export interface WorldBirdFlock {
  readonly model: string;
  readonly id: string;
  readonly settlement: string;
  readonly center: Vec3;
  readonly radius: number;
  readonly count: number;
  readonly stages: readonly WorldTimeStage[];
}

/** A voxel vehicle travelling smoothly along a modern urban arterial lane. */
export interface WorldVehicleLoop {
  readonly id: string;
  readonly settlement: string;
  readonly kind: string;
  readonly model: string;
  readonly color: number;
  readonly speedMps: number;
  /** Fraction of the full cycle, including stop-bar holds and the offscreen reset. */
  readonly phase?: number;
  readonly holds?: readonly { readonly at: number; readonly dwellS: number }[];
  readonly points: readonly Vec3[];
  readonly closed: boolean;
  readonly stages: readonly WorldTimeStage[];
}

export interface WorldLifeState {
  readonly ambientPresets?: WorldAmbientPresetMap;
  readonly ambientEmitters: readonly WorldAmbientEmitter[];
  readonly residents: readonly WorldResident[];
  /** Sorted unique residentModels the residents reference; each ships `npcs/<model>.*` sidecars. */
  readonly residentModels: readonly string[];
  readonly animals: readonly WorldAnimal[];
  readonly flocks: readonly WorldBirdFlock[];
  readonly vehicles?: readonly WorldVehicleLoop[];
}
