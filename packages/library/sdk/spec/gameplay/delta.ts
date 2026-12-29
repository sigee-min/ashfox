import type { EntityFrame } from './entities';
import type { SpatialPoint } from '../spatial';
import type { RegionalRevision } from '../regionalIndex';

/** AFXD, version 2. Little endian, UTF-8 with u16 lengths, u32 counts,
 * one-byte tags/booleans, f64 metres and seconds, safe u64 counts.
 * Strings sort by UTF-8 bytes. Optional values use a presence byte. */
export interface DeltaAction {
  clip: string;
  priority: number;
  loop: boolean;
  extractTravel: boolean;
  interruptible: boolean;
  time: number;
  cycle: number;
  /** Boundaries through time, including entries at zero, in this cycle. */
  consumed: number;
}
export interface DeltaLink {
  parent: string;
  socket: string;
  role: 'equipment' | 'seat' | 'cargo';
  velocity: SpatialPoint;
}
export interface DeltaEntity {
  id: string;
  asset: string;
  frame: EntityFrame;
  action?: DeltaAction;
  link?: DeltaLink;
  motion?: { velocity: SpatialPoint; yaw: number };
}
export interface DeltaCell {
  cell: readonly [number, number, number];
  /** One-based definition ordinal. Zero with zero facing and state is air. */
  blockId: number;
  facing: number;
  state: number;
}
export interface DeltaInteraction {
  id: string;
  revision: number;
  active: boolean;
  blocked: boolean;
  value: number;
}
export interface DeltaWindow {
  id: string;
  event: string;
  cycle: number;
  kind: 'hit_window' | 'i_frame' | 'projectile_release';
  start: number;
  repeat: boolean;
  targets: string[];
  features: string[];
  projectile?: {
    origin: SpatialPoint;
    velocity: SpatialPoint;
    gravity: SpatialPoint;
    radius: number;
    lifetime: number;
  };
}
export interface DeltaDocument {
  world: string;
  baseDigest: string;
  revision: number;
  tick: number;
  period: number;
  cells: DeltaCell[];
  removed: string[];
  entities: DeltaEntity[];
  interactions: DeltaInteraction[];
  sequences: { id: string; sequence: number }[];
  windows: DeltaWindow[];
}

/** Read-only authority from the verified delivery and game bindings.
 * Check authored materials, clips, sockets, capacities and interaction ranges.
 * The revision is the requested save cut, independent of runtime generations. */
export interface DeltaBase extends Pick<RegionalRevision, 'world' | 'baseDigest' | 'revision'> {
  entities: ReadonlyMap<string, DeltaEntity>;
  cell(change: DeltaCell): boolean;
  entity(entity: DeltaEntity, parent?: DeltaEntity): boolean;
  interaction(state: DeltaInteraction): boolean;
  window(window: DeltaWindow, owner: DeltaEntity): boolean;
}
