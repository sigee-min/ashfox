import type { SourceSpan } from '../../source/contract';

export const WORLD_BOULEVARD_MEDIANS = ['planted', 'guardrail'] as const;
export type WorldBoulevardMedian = (typeof WORLD_BOULEVARD_MEDIANS)[number];

/**
 * `streetwall { ... }` inside a `boulevard`: continuous office towers on both frontages. Podium
 * lots mix the listed `podiums` (import aliases); every tower stacks one of the `variants` shafts
 * `floors` times and caps it with `crown`. Ranges are inclusive integer `(min, max)` pairs.
 */
export interface WorldStreetwallSpec {
  readonly podiums: readonly string[];
  readonly variants: readonly string[];
  readonly crown: string;
  readonly floors: readonly [number, number];
  readonly gap: readonly [number, number];
  readonly span: SourceSpan;
}

export interface WorldBoulevardSpec {
  readonly name: string;
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly lanes: 6 | 8;
  readonly laneWidth: number;
  readonly median: WorldBoulevardMedian;
  readonly medianWidth: number;
  readonly sidewalkWidth: number;
  readonly treePitch: number;
  readonly crossings: readonly number[];
  readonly frontageSetback: number;
  readonly streetwall?: WorldStreetwallSpec;
  readonly span: SourceSpan;
}
