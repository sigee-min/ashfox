import { FNV1A_OFFSET, fnv1a32 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';

import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRenderLayer,
  type StyleDnaArch,
  type StyleDnaMood,
  type SubVoxelBoxIR,
} from './contract';
import { DEFAULT_MOOD_BY_ARCH } from './styleDna';
import { effectivePropYaw, propBoxRotation16 } from './zoneRect';

interface MoodEmissivePalette {
  readonly lamp: string;
  readonly strip: string;
  readonly ember: string;
  readonly emberCore: string;
}

const MOOD_EMISSIVE_PACKED: Readonly<Record<StyleDnaMood, string>> = {
  warm_hearth: '#ff9d3b|#ffbe6b|#ff5a14|#ffe680',
  zen_daylight: '#ffe194|#fff0c2|#ff6e24|#ffeb99',
  minimal_bright: '#fff1d0|#e8f4ff|#ff7b29|#fff0a8',
  cyber_neon: '#2de2ff|#4ce8ff|#28c7ff|#a6f6ff',
  arcane_dusk: '#b97aff|#9b5eff|#d94eff|#f0b8ff',
  sunbaked_ochre: '#ffa834|#ffd070|#ff6518|#ffe07d',
};

const MOOD_PALETTES = Object.fromEntries(
  (Object.entries(MOOD_EMISSIVE_PACKED) as [StyleDnaMood, string][]).map(([k, v]) => {
    const [lamp = '', strip = '', ember = '', emberCore = ''] = v.split('|');
    return [k, { lamp, strip, ember, emberCore }];
  }),
) as Readonly<Record<StyleDnaMood, MoodEmissivePalette>>;

/** Resolves calibrated emissive accent colors for sconces, lamps, strip lights, and hearth embers. */
export const moodEmissivePalette = (mood: StyleDnaMood): MoodEmissivePalette => MOOD_PALETTES[mood];

export interface StyleMaterials {
  readonly wood: string;
  readonly darkWood: string;
  readonly trim: string;
  readonly metal: string;
  readonly stone: string;
  readonly fabric: string;
  readonly accent: string;
  readonly emissiveColor: string;
  readonly emberColor: string;
  readonly emberCoreColor: string;
}

export interface JoinEdges {
  readonly left: boolean;
  readonly right: boolean;
  readonly front: boolean;
  readonly back: boolean;
}

export const NO_JOINS: JoinEdges = {
  left: false,
  right: false,
  front: false,
  back: false,
};

const STYLE_PACKED: Readonly<Record<StyleDnaArch, string>> = {
  rustic:
    'oak_planks|spruce_planks|timber_trim|iron_flue|cobblestone|carpet_red|gold_block|#ff8a2b',
  japanese:
    'birch_planks|dark_oak_planks|timber_trim|iron_flue|smooth_stone|carpet_moss|plaster_cream|#ffd984',
  modern:
    'birch_planks|dark_oak_planks|plaster_white|iron_flue|smooth_stone|carpet_blue|iron_block|#7ae4ff',
  scifi:
    'iron_block|deepslate_tiles|iron_flue|iron_flue|deepslate_bricks|carpet_blue|stained_glass|#2de2ff',
  gothic:
    'dark_oak_planks|spruce_planks|timber_trim|iron_flue|deepslate_bricks|carpet_red|gold_block|#b566ff',
  desert: 'terracotta|oak_planks|plaster_cream|gold_block|terracotta|carpet_red|gold_block|#ffa834',
  industrial:
    'spruce_planks|deepslate_tiles|iron_flue|iron_flue|bricks|carpet_moss|iron_block|#ff7a24',
  nordic:
    'birch_planks|oak_planks|plaster_white|iron_flue|stone_bricks|carpet_blue|plaster_cream|#ffe09e',
};

const parseStyle = (packed: string, arch: StyleDnaArch): StyleMaterials => {
  const [w, d, t, m, s, f, a, e] = packed.split('|');
  const moodPal = MOOD_PALETTES[DEFAULT_MOOD_BY_ARCH[arch]];
  return {
    wood: w!,
    darkWood: d!,
    trim: t!,
    metal: m!,
    stone: s!,
    fabric: f!,
    accent: a!,
    emissiveColor: e!,
    emberColor: moodPal.ember,
    emberCoreColor: moodPal.emberCore,
  };
};

const STYLE_MATERIALS = Object.fromEntries(
  (Object.entries(STYLE_PACKED) as [StyleDnaArch, string][]).map(([k, v]) => [k, parseStyle(v, k)]),
) as Readonly<Record<StyleDnaArch, StyleMaterials>>;

/** Resolves theme materials with optional mood-driven emissive colors. */
export const materialsForStyle = (arch: StyleDnaArch, mood?: StyleDnaMood): StyleMaterials => {
  const base = STYLE_MATERIALS[arch];
  if (!mood) return base;
  const mp = MOOD_PALETTES[mood];
  return {
    ...base,
    emissiveColor: mp.lamp,
    emberColor: mp.ember,
    emberCoreColor: mp.emberCore,
  };
};

/** Deterministic 32-bit FNV-1a hash normalized to [0, 1). */
export const hashSeed01 = (seed: number, salt: string): number =>
  fnv1a32(salt, (FNV1A_OFFSET ^ (seed | 0)) >>> 0) / 4294967296;

export const signedSeed = (seed: number, salt: string): number => hashSeed01(seed, salt) * 2 - 1;

export interface LocalBoxDraft {
  readonly tag: string;
  readonly part?: 'detail' | 'caster' | 'relief';
  readonly from: Vec3;
  readonly to: Vec3;
  readonly tile: string;
  readonly layer?: InteriorRenderLayer;
  readonly colorTint?: string;
}

/** Draft boxes and the local Y of their designated support surface. */
export const box16 = (
  name: string | readonly [string, NonNullable<LocalBoxDraft['part']>],
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tile: string,
  layer: InteriorRenderLayer = 'opaque',
  colorTint?: string,
): LocalBoxDraft => ({
  ...(typeof name === 'string' ? { tag: name } : { tag: name[0], part: name[1] }),
  from: [x0, y0, z0],
  to: [x1, y1, z1],
  tile,
  layer,
  ...(colorTint ? { colorTint } : {}),
});

/** Authored placement dimensions remain the pose envelope even for shallower geometry. */
export const authoredPropSizeB = (spec: InteriorPropSpec): readonly [number, number] =>
  spec.size ?? [1, 1];

const rotatePt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [d16 - z, y, x];
  if (facing === 'south') return [w16 - x, y, d16 - z];
  if (facing === 'west') return [z, y, w16 - x];
  return [x, y, z];
};

const resolveBoxPivot16 = (
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): Vec3 => {
  const rotW = facing === 'east' || facing === 'west' ? d16 : w16;
  const rotD = facing === 'east' || facing === 'west' ? w16 : d16;
  return [origin16[0] + rotW / 2, origin16[1], origin16[2] + rotD / 2];
};

interface ResolvedPropPose {
  readonly origin16: Vec3;
  readonly pivot16: Vec3;
  readonly anchorPos: Vec3;
  readonly rotationYDeg: number;
}

/** Resolves a prop's post-translation 1/16 origin, geometry pivot, and block-space hook anchor. */
export const resolvePropPose = (
  baseAt: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
  offsetX16: number,
  offsetZ16: number,
  rotationYDeg: number,
): ResolvedPropPose => {
  const origin16: Vec3 = [
    baseAt[0] * SUBVOXEL_UNITS_PER_BLOCK + offsetX16,
    baseAt[1] * SUBVOXEL_UNITS_PER_BLOCK,
    baseAt[2] * SUBVOXEL_UNITS_PER_BLOCK + offsetZ16,
  ];
  const pivot16 = resolveBoxPivot16(origin16, w16, d16, facing);
  return {
    origin16,
    pivot16,
    anchorPos: [
      pivot16[0] / SUBVOXEL_UNITS_PER_BLOCK,
      pivot16[1] / SUBVOXEL_UNITS_PER_BLOCK,
      pivot16[2] / SUBVOXEL_UNITS_PER_BLOCK,
    ],
    rotationYDeg: effectivePropYaw(rotationYDeg),
  };
};

/** Applies the same authored cardinal frame to geometry and footprint boxes. */
export const orientLocalBox16 = (
  from: Vec3,
  to: Vec3,
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): { readonly from_16: Vec3; readonly to_16: Vec3 } => {
  const a = rotatePt(from, w16, d16, facing);
  const c = rotatePt(to, w16, d16, facing);
  return {
    from_16: [
      origin16[0] + Math.min(a[0], c[0]),
      origin16[1] + Math.min(a[1], c[1]),
      origin16[2] + Math.min(a[2], c[2]),
    ],
    to_16: [
      origin16[0] + Math.max(a[0], c[0]),
      origin16[1] + Math.max(a[1], c[1]),
      origin16[2] + Math.max(a[2], c[2]),
    ],
  };
};

export const finalizeLocalBoxes = (
  id: string,
  drafts: readonly LocalBoxDraft[],
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
  rotationYDeg = 0,
  zoneId?: string,
): readonly SubVoxelBoxIR[] => {
  const rotation = propBoxRotation16(resolveBoxPivot16(origin16, w16, d16, facing), rotationYDeg);
  return drafts.map((b, idx) => {
    const detail = b.part === 'detail' || b.part === 'relief';
    const bounds = orientLocalBox16(b.from, b.to, origin16, w16, d16, facing);
    return {
      id: `${id}:${b.tag}:${idx}`,
      ...bounds,
      collides: !detail,
      contactShade: b.part === 'caster' || b.part === 'relief' || bounds.from_16[1] === origin16[1],
      lightSource: b.layer === 'emissive',
      ...(detail ? { fixture: 'detail' as const } : {}),
      tile_id: b.tile,
      layer: b.layer ?? 'opaque',
      ...(b.colorTint ? { color_tint: b.colorTint } : {}),
      ...rotation,
      ...(bounds.from_16[1] === origin16[1] ? { contact_ao: 0.7 } : {}),
      semantic_tag: detail ? `clutter:${b.tag}` : `prop:${b.tag}`,
      ...(zoneId ? { zone_id: zoneId } : {}),
    };
  });
};
