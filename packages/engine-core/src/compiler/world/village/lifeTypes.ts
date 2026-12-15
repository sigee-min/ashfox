import type { WORLD_LIVESTOCK } from '../../../../../../packages/library/sdk/spec/lifeModels';
import type { Vec3 } from '../../../model/identity';
import type { WorldAmbientPresetMap } from '../../../../../../packages/library/sdk/spec/ambient';
import type {
  WorldAmbientEmitter,
  WorldNpcArchetype,
  WorldTimeStage,
} from '../../../../../../packages/library/sdk/spec/worldManifest';

const activities = [
  'door',
  'sit',
  'browse',
  'draw_water',
  'read_notices',
  'smith',
  'chores',
  'tend_field',
  'watch',
  'forage',
] as const;
export type WorldLifeActivity = (typeof activities)[number];
export const isLifeActivity = (value: string): value is WorldLifeActivity =>
  activities.some((a) => a === value);

export type Destination = 'water' | 'notices' | 'shopping' | 'rest' | 'morning' | 'midday';
export type PropSide = 'front' | 'left' | 'right' | 'back';

export interface ResidentPursuit {
  readonly groups: readonly Destination[];
  readonly activity: WorldLifeActivity;
  readonly dwellS: number;
  readonly sides: readonly PropSide[];
  readonly outward?: true;
}

export interface WorldLifeStop {
  /** Index into the loop's points. */
  readonly at: number;
  readonly activity: WorldLifeActivity;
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

export type WorldTrade =
  'villager' | 'farmer' | 'smith' | 'shopkeeper' | 'innkeeper' | 'guard' | 'commuter';

/** Someone who lives behind a real door; outside their loops' stages they are indoors. */
export interface WorldResident {
  readonly id: string;
  readonly settlement: string;
  readonly home: string;
  readonly trade: WorldTrade;
  /** Showcase humanoid model this resident renders as. */
  readonly archetype: WorldNpcArchetype;
  readonly loops: readonly WorldLifeLoop[];
}

export interface WorldAnimal {
  readonly id: string;
  readonly settlement: string;
  /** Building or farm plot whose ground the animal never leaves. */
  readonly yard: string;
  readonly species: (typeof WORLD_LIVESTOCK)[keyof typeof WORLD_LIVESTOCK];
  readonly loops: readonly WorldLifeLoop[];
}

/** Birds circling above the rooftops of one settlement. */
export interface WorldBirdFlock {
  readonly id: string;
  readonly settlement: string;
  readonly center: Vec3;
  readonly radius: number;
  readonly count: number;
  readonly stages: readonly WorldTimeStage[];
}

export type WorldVehicleKind = 'sedan' | 'taxi' | 'van';

/** A voxel vehicle travelling smoothly along a modern urban arterial lane. */
export interface WorldVehicleLoop {
  readonly id: string;
  readonly settlement: string;
  readonly kind: WorldVehicleKind;
  readonly color: number;
  readonly speedMps: number;
  readonly points: readonly Vec3[];
  readonly closed: boolean;
  readonly stages: readonly WorldTimeStage[];
}

export interface WorldLifeState {
  readonly ambientPresets?: WorldAmbientPresetMap;
  readonly ambientEmitters: readonly WorldAmbientEmitter[];
  readonly residents: readonly WorldResident[];
  /** Sorted unique archetypes the residents reference; each ships `npcs/<archetype>.*` sidecars. */
  readonly archetypes: readonly WorldNpcArchetype[];
  readonly animals: readonly WorldAnimal[];
  readonly flocks: readonly WorldBirdFlock[];
  readonly vehicles?: readonly WorldVehicleLoop[];
}
