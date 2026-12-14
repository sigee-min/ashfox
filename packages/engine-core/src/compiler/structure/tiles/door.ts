export interface DoorParts {
  readonly panel: string;
  readonly window: string;
  readonly handle: string;
  readonly trim: string | null;
}
export const woodenDoor = (panel: string): DoorParts =>
  Object.freeze({ panel, window: 'glass', handle: 'gold_block', trim: null });
export const ironDoor: DoorParts = Object.freeze({
  panel: 'iron_block',
  window: 'iron_bars',
  handle: 'iron_flue',
  trim: 'iron_flue',
});
