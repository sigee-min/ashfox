/** One stacked tower module above a podium placement: compiled structure id and its lift. */
export interface WorldPlacementStackLevel {
  readonly structure: string;
  /** Height above the podium frame where this module's frame sits. */
  readonly yOffset: number;
}

/** Shaft/crown frame on the podium: local x offset to the shaft centre and shared footprint. */
export interface WorldPlacementStackFrame {
  readonly offsetX: number;
  readonly footprint: readonly [number, number];
}

/** Sealed tower stack on a podium placement: ordered modules and their shared shaft/crown frame. */
export interface WorldPlacementStack {
  readonly levels: readonly WorldPlacementStackLevel[];
  readonly frame: WorldPlacementStackFrame;
}
