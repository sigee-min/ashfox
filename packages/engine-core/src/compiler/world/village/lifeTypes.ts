import type { Vec3 } from '../../../model/identity';
import type { AcousticSpace } from '../../../project/structure/contract';
import type {
  WorldNpcArchetype,
  WorldTimeStage,
} from '../../../../../../library/sdk/spec/worldManifest';

/** Strength from 0 to 1 at each time stage. */
export type WorldStageLevels = Readonly<Record<WorldTimeStage, number>>;

/** A plume rising from a burning fire, at the mouth of its chimney or over an open hearth. */
export interface WorldSmokeEmitter {
  readonly id: string;
  readonly settlement: string;
  readonly building?: string;
  /** `forge` rolls dark and amber-lit; `hearth` is a thin pale wisp. */
  readonly kind: 'forge' | 'hearth';
  readonly position: Vec3;
  /** Half width of the opening the smoke leaves through. */
  readonly radius: number;
  readonly levels: WorldStageLevels;
}

export type WorldSoundCue =
  | 'anvil_strike'
  | 'forge_crackle'
  | 'hearth_crackle'
  | 'tavern_murmur'
  | 'market_murmur'
  | 'fountain_splash'
  | 'well_bucket'
  | 'chapel_bell'
  | 'birdsong'
  | 'crickets'
  | 'night_wind'
  | 'chicken_cluck'
  | 'livestock_call';

export interface WorldSoundLayer {
  readonly cue: WorldSoundCue;
  /** Seconds of silence between plays, shortest then longest; a layer without it loops. */
  readonly everyS?: readonly [number, number];
  /** Linear gain at full level inside `innerRadius`. */
  readonly gain: number;
  readonly levels: WorldStageLevels;
}

/** Sounds heard around one place: full inside `innerRadius`, silent beyond `radius`. */
export interface WorldSoundZone {
  readonly id: string;
  readonly settlement: string;
  readonly building?: string;
  readonly kind: 'forge' | 'tavern' | 'chapel' | 'plaza' | 'farmyard' | 'surroundings';
  readonly position: Vec3;
  readonly innerRadius: number;
  readonly radius: number;
  /** Room the sound is made in, for reverb and for muffling it outside the walls. */
  readonly space: AcousticSpace;
  readonly layers: readonly WorldSoundLayer[];
}

export type WorldLifeActivity =
  | 'door'
  | 'sit'
  | 'browse'
  | 'draw_water'
  | 'read_notices'
  | 'smith'
  | 'chores'
  | 'tend_field'
  | 'watch'
  | 'forage';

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
  readonly species: 'chicken' | 'sheep' | 'cow';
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
  readonly smoke: readonly WorldSmokeEmitter[];
  readonly soundZones: readonly WorldSoundZone[];
  readonly residents: readonly WorldResident[];
  /** Sorted unique archetypes the residents reference; each ships `npcs/<archetype>.*` sidecars. */
  readonly archetypes: readonly WorldNpcArchetype[];
  readonly animals: readonly WorldAnimal[];
  readonly flocks: readonly WorldBirdFlock[];
  readonly vehicles?: readonly WorldVehicleLoop[];
}
