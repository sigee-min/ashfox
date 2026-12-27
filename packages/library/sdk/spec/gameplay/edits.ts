import type {
  RegionalArchetype,
  RegionalCompletion,
  RegionalRevision,
  RegionalTileRecord,
} from '../regionalIndex';
import type { NavigationChange } from './navigation';

/** Absolute block coordinates. A break names the material to remove. A place
 * requires air. The compiler resolves these preconditions against expected. */
export interface BlockEdit {
  readonly cell: readonly [number, number, number];
  readonly action: 'break' | 'place';
  readonly material: string;
}

/** One operation or a nonempty atomic batch. The expected revision includes
 * world ID, generation and base digest. A cell can occur only once. */
export interface BlockCommand {
  readonly expected: RegionalRevision;
  readonly commandId: string;
  readonly changes: readonly BlockEdit[];
}

export const LIVE_QUADS = 'live:quads';

/** A placement-local design includes the rebuilt interior and openings.
 * File bytes follow design.files order, including spatial.json. Empty entries reuse the exact authored file. */
export interface BlockPlacement {
  readonly ticket: RegionalRevision;
  readonly commandId: string;
  readonly source: number;
  readonly slot: number;
  readonly placement: string;
  readonly design: RegionalArchetype;
  readonly files: readonly Uint8Array[];
}

/** A single compiler reply for the entire command. columns adds light receivers
 * and placement owners beyond the edited cells. Tile completions carry ticket. */
export interface BlockProduct {
  readonly ticket: RegionalRevision;
  readonly commandId: string;
  readonly columns: readonly (readonly [number, number])[];
  readonly records: readonly RegionalTileRecord[];
  readonly completed: readonly RegionalCompletion[];
  readonly placements: readonly BlockPlacement[];
}

export type BlockFailure =
  'invalid' | 'stale' | 'oversized' | 'denied' | 'obstructed' | 'cancelled' | 'unavailable';

export type BlockResult =
  | { readonly failure: BlockFailure }
  | { readonly command: BlockCommand; readonly revision: RegionalRevision };

/** The host supplies live player and creature bounds in absolute metres and a
 * side-effect-free permission check. Sample both again at the fixed boundary. */
export interface BlockAuthority {
  readonly limit: number;
  permit(command: BlockCommand): boolean;
  occupants(): Iterable<NavigationChange>;
}
