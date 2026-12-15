export type Point = readonly [number, number];
export type MirrorMode = 'none' | 'x' | 'y' | 'xy';

export const BADGE_VARIANTS = Object.freeze([
  'shield',
  'crest',
  'diamond',
  'hex',
  'octagon',
  'heart',
  'drop',
  'arrow',
  'chevron',
  'cross',
  'flame',
  'bolt',
  'leaf',
  'crown',
  'glyph',
] as const);
export type BadgeVariant = (typeof BADGE_VARIANTS)[number];

const STROKED_BADGES = ['glyph', 'chevron'] as const satisfies readonly BadgeVariant[];
export type StrokedBadgeVariant = (typeof STROKED_BADGES)[number];
export const isStrokedBadge = (variant: BadgeVariant): variant is StrokedBadgeVariant =>
  STROKED_BADGES.some((name) => name === variant);

export const BADGE_GLYPHS = Object.freeze([
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  'N',
  '!',
  '?',
  '+',
  'X',
  '-',
] as const);

export type BadgeGlyph = (typeof BADGE_GLYPHS)[number];
export type ShapeSpec =
  | {
      readonly kind: 'rect';
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly radius?: number;
      readonly chamfer?: number;
      readonly rotation?: number;
    }
  | {
      readonly kind: 'ellipse';
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly rotation?: number;
    }
  | {
      readonly kind: 'capsule';
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly radius: number;
      readonly r2?: number;
    }
  | {
      readonly kind: 'polygon';
      readonly points: readonly Point[];
      readonly radius?: number;
    }
  | {
      readonly kind: 'line';
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly thickness: number;
    }
  | {
      readonly kind: 'blade';
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly base_width: number;
      readonly tip_width: number;
      readonly belly: number;
      readonly curve: number;
    }
  | {
      readonly kind: 'arc';
      readonly cx: number;
      readonly cy: number;
      readonly radius: number;
      readonly thickness: number;
      readonly start_deg: number;
      readonly end_deg: number;
      readonly cap: 'round' | 'flat';
    }
  | {
      readonly kind: 'ring';
      readonly cx: number;
      readonly cy: number;
      readonly radius: number;
      readonly thickness: number;
    }
  | {
      readonly kind: 'star';
      readonly cx: number;
      readonly cy: number;
      readonly outer_r: number;
      readonly inner_r: number;
      readonly points: number;
      readonly rotation: number;
      readonly roundness: number;
    }
  | {
      readonly kind: 'bezier';
      readonly points: readonly Point[];
      readonly thickness: number;
      readonly end_thickness?: number;
    }
  | {
      readonly kind: 'badge';
      readonly variant: BadgeVariant;
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly rotation: number;
      readonly text?: BadgeGlyph;
      readonly stroke?: number;
    };

interface MaskShapeEntry {
  readonly shape: ShapeSpec;
  readonly mode: 'add' | 'subtract';
}

export interface SpriteMask {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly shapes: readonly MaskShapeEntry[];
  readonly mirror: MirrorMode;
}

export interface MaskPrimitive {
  readonly id: string;
  readonly shape: ShapeSpec;
  readonly mode: 'add' | 'subtract' | 'intersect';
  readonly mirror: Exclude<MirrorMode, 'xy'>;
  readonly count: number;
  readonly step: Point;
}
