
export type Destination = 'water' | 'notices' | 'shopping' | 'rest' | 'morning' | 'midday';
export type PropSide = 'front' | 'left' | 'right' | 'back';

export interface ResidentPursuit {
  readonly groups: readonly Destination[];
  readonly activity: string;
  readonly dwellS: number;
  readonly sides: readonly PropSide[];
  readonly outward?: true;
}

