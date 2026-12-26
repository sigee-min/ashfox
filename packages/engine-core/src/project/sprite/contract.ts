import type { PatchCells, Point } from '../../textures/shape/contract';
export type { Point } from '../../textures/shape/contract';
import { SourceInputError, type SourceInputDetail } from '../source/failure';
import type { SpriteNineSlice } from '../../sdk/gameManifest';
export type { SpriteNineSlice };

export type SpriteProfile =
  'item' | 'tile' | 'icon' | 'decal' | 'ui_9slice' | 'crosshair' | 'hud_bar';
export const SPRITE_PROFILES: readonly SpriteProfile[] = Object.freeze([
  'item',
  'tile',
  'icon',
  'decal',
  'ui_9slice',
  'crosshair',
  'hud_bar',
]);
export const SPRITE_CANVAS_MAX = 256;
export const SPRITE_LAYOUT_ENTRIES = 524_288;
export const DEFAULT_SPRITE_SIZE = 128;

type Primitive =
  | {
      readonly kind: 'patch';
      readonly cells: PatchCells;
      readonly index?: number;
      readonly at: Point;
    }
  | { readonly kind: 'rect' | 'disc'; readonly at: Point; readonly size: Point }
  | { readonly kind: 'line'; readonly from: Point; readonly to: Point }
  | { readonly kind: 'polygon'; readonly points: readonly Point[] };

export type CellOperation = Primitive & { readonly subtract?: boolean; readonly tone?: number };
export interface Plane {
  readonly id: string;
  readonly at: Point;
  readonly axes?: readonly [Point, Point];
  readonly mask: readonly CellOperation[];
  readonly clip?: { readonly target: string; readonly inset: number };
  readonly ramp: string;
  readonly stop: number;
  readonly top?: number;
  readonly shadow?: number;
  readonly dither?: number;
  readonly outline: number | 'off' | 'sel_out';
  readonly intent?: 'glyph' | 'highlight';
}

export interface SpriteDocument {
  readonly materials: readonly {
    readonly id: string;
    readonly ramp: readonly string[];
    readonly opacity: number;
  }[];
  readonly item: {
    readonly id: string;
    readonly profile: SpriteProfile;
    readonly canvas: Point;
    readonly slice?: SpriteNineSlice;
    readonly anchors: readonly { id: string; at: Point }[];
    readonly layers: readonly Plane[];
  };
}
export type SpriteDiagnostic = SourceInputDetail;

export class SpriteInputError extends SourceInputError {
  constructor(detail: SourceInputDetail) {
    super(detail);
    this.name = 'SpriteInputError';
  }
}

export const SPRITE_POLICY = 'sprite:indexed:png';
