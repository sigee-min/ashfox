import { MAX_TEXTURE_WORK } from '../../../../textures/limits';
import type { SourceSpan } from '../../../../project/source/contract';
import { faceTexelToLocal } from '../../../../model/faceTexel';
import type { TextureAlphaMask, TextureCanvasDetail } from '../../../../model/texture';
import {
  PRESERVE_RASTER_MAX_DETAILS,
  PRESERVE_RASTER_MAX_TOTAL_DETAILS,
} from '../../../../textures/limits';
import type { AssetTextureIssue } from './contract';
import { coherentValue, type ClusterDensity } from './cluster';
import type { PaletteRole } from './palette';

export type PaintTone = 0 | 1 | 2 | 3 | 4;
export type FaceDirection = 'north' | 'south' | 'east' | 'west' | 'up' | 'down';

export interface TextureRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly density?: 1 | 2 | 4;
  readonly direction?: FaceDirection;
  readonly boxSize?: readonly [number, number, number];
  readonly pointAt: (x: number, y: number) => readonly [number, number, number];
}

export interface TextureStampCell {
  readonly role: string;
}

export interface TextureStamp {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly cells: readonly (TextureStampCell | null)[];
  readonly span?: SourceSpan;
}

export interface PaintGrid {
  readonly width: number;
  readonly height: number;
  readonly roles: readonly PaletteRole[];
  readonly roleIds: Readonly<Pick<ReadonlyMap<string, number>, 'get'>>;
  readonly values: Uint16Array;
  readonly tones: Uint8Array;
  gradientSide?: Uint8Array;
  readonly relief: Int8Array;
  readonly eyePixels: Set<number>;
  eyeDeclared: boolean;
  readonly fixed: Uint8Array;
  readonly ao: Uint8Array;
}

export interface PatternSettings {
  readonly paint: string;
  readonly scale: readonly [number, number, number];
  readonly density: ClusterDensity;
  readonly phase: number;
}

export const toneColor = (role: PaletteRole, tone: PaintTone): string => {
  if (role.kind === 'color') return role.color;
  return role.tones[tone];
};

export type PaintGridFactory = (width: number, height: number) => PaintGrid;

export const createPaintGridFactory = (
  palette: ReadonlyMap<string, PaletteRole>,
): PaintGridFactory => {
  const names = [...palette.keys()].sort();
  const roles: PaletteRole[] = [Object.freeze({ kind: 'color', color: '#000000' })];
  const roleIds = new Map<string, number>();
  for (const name of names) {
    roleIds.set(name, roles.length);
    roles.push(palette.get(name)!);
  }
  const sharedRoles = Object.freeze(roles);
  const lookup = Object.freeze({ get: (name: string) => roleIds.get(name) });
  return (width, height) => ({
    width,
    height,
    roles: sharedRoles,
    roleIds: lookup,
    values: new Uint16Array(width * height),
    tones: new Uint8Array(width * height),
    relief: new Int8Array(width * height),
    eyePixels: new Set<number>(),
    eyeDeclared: false,
    fixed: new Uint8Array(width * height),
    ao: new Uint8Array(width * height),
  });
};

export interface TextureSceneContext {
  readonly obbs: readonly import('./contract').SceneObb[];
  readonly byChart: ReadonlyMap<string, readonly import('./contract').SceneObb[]>;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly worldPointFor: (
    chartId: string,
    region: TextureRegion,
    x: number,
    y: number,
  ) => readonly [number, number, number];
}

/** Map a region-local pixel (x, y) to continuous 3D surface coordinates in [0, w] x [0, h] x [0, d]. */
export const boxSurfacePoint = (
  region: TextureRegion,
  x: number,
  y: number,
): readonly [number, number, number] => {
  if (region.boxSize === undefined || region.direction === undefined) {
    const s = region.density ?? 1;
    return [(x + 0.5) / s, region.height / s - (y + 0.5) / s, 0] as const;
  }
  const [w, h, d] = region.boxSize;
  return faceTexelToLocal(
    region.direction,
    [0, 0, 0],
    [w, h, d],
    (x + 0.5) / region.width,
    (y + 0.5) / region.height,
  );
};

/**
 * Apply accumulated Contact AO tone reductions onto unfixed ramp texels. Only unlit
 * (emissive) textures call this: lit textures keep AO solely in ORM.R so it is never
 * applied twice.
 */
export const applyAoToGrid = (grid: PaintGrid): void => {
  for (let index = 0; index < grid.ao.length; index += 1) {
    const step = grid.ao[index]!;
    if (step === 0 || grid.fixed[index] !== 0) continue;
    if (grid.roles[grid.values[index]!]?.kind !== 'ramp') continue;
    grid.tones[index] = Math.max(0, grid.tones[index]! - step);
  }
};

export const roleId = (grid: PaintGrid, name: string): number | null =>
  grid.roleIds.get(name) ?? null;

const inBounds = (grid: PaintGrid, x: number, y: number): boolean =>
  Number.isSafeInteger(x) &&
  Number.isSafeInteger(y) &&
  x >= 0 &&
  y >= 0 &&
  x < grid.width &&
  y < grid.height;

export const paint = (
  grid: PaintGrid,
  x: number,
  y: number,
  role: number,
  tone: PaintTone,
): void => {
  if (!inBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
  const index = y * grid.width + x;
  if (grid.eyePixels.size) grid.eyePixels.delete(index);
  if (grid.gradientSide) grid.gradientSide[index] = 0;
  grid.values[index] = role;
  grid.tones[index] = tone;
};

export const paintStamp = (
  grid: PaintGrid,
  x: number,
  y: number,
  role: number,
  tone: PaintTone,
): void => {
  if (!inBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
  paint(grid, x, y, role, tone);
  grid.fixed[y * grid.width + x] = 1;
};

export const fill = (
  grid: PaintGrid,
  x: number,
  y: number,
  width: number,
  height: number,
  role: number,
  tone: PaintTone,
): void => {
  for (let row = Math.max(0, y); row < Math.min(grid.height, y + height); row += 1) {
    for (let column = Math.max(0, x); column < Math.min(grid.width, x + width); column += 1) {
      paint(grid, column, row, role, tone);
    }
  }
};

const validBox = (size: readonly [number, number, number]): boolean =>
  size.length === 3 && size.every((value) => Number.isSafeInteger(value) && value > 0);

/** Return the canonical net for a geometry-owned box chart. */
export const boxRegions = (
  size: readonly [number, number, number],
  density: 1 | 2 | 4 = 1,
): readonly TextureRegion[] | null => {
  if (!validBox(size)) return null;
  const width = size[0] * density;
  const height = size[1] * density;
  const depth = size[2] * density;
  const texels: readonly [number, number, number] = [width, height, depth];
  // Net placement follows cubeUv; each texel's 3D cell follows the face authority so
  // coherent noise stays continuous across the real geometry's edges.
  const region = (
    direction: FaceDirection,
    x: number,
    y: number,
    regionWidth: number,
    regionHeight: number,
  ): TextureRegion => ({
    x,
    y,
    width: regionWidth,
    height: regionHeight,
    direction,
    pointAt: (px, py) => {
      const point = faceTexelToLocal(
        direction,
        [0, 0, 0],
        texels,
        (px + 0.5) / regionWidth,
        (py + 0.5) / regionHeight,
      );
      return [
        Math.min(width - 1, Math.floor(point[0])),
        Math.min(height - 1, Math.floor(point[1])),
        Math.min(depth - 1, Math.floor(point[2])),
      ];
    },
  });
  const regions: Readonly<Record<FaceDirection, TextureRegion>> = {
    west: region('west', 0, depth, depth, height),
    north: region('north', depth, depth, width, height),
    east: region('east', depth + width, depth, depth, height),
    south: region('south', depth + width + depth, depth, width, height),
    up: region('up', depth, 0, width, depth),
    down: region('down', depth + width, 0, width, depth),
  };
  return Object.freeze(
    ['north', 'south', 'east', 'west', 'up', 'down'].map((id) =>
      Object.freeze({
        ...regions[id as FaceDirection]!,
        density,
        boxSize: size,
      }),
    ),
  );
};

export const sampleBudget = (
  regions: readonly Pick<TextureRegion, 'width' | 'height'>[],
  cost: number,
): number | null => {
  let total = 0;
  for (const region of regions) {
    const size = region.width * region.height;
    if (!Number.isSafeInteger(size) || size < 0 || total > MAX_TEXTURE_WORK - size * cost)
      return null;
    total += size * cost;
  }
  return total;
};

const paintPatternRegion = (
  grid: PaintGrid,
  region: TextureRegion,
  settings: PatternSettings,
  selected: number,
  threshold: number,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      if (coherentValue(region.pointAt(x, y), settings.scale, settings.phase, 0) < threshold) {
        paint(grid, region.x + x, region.y + y, selected, 2);
      }
    }
  }
};

export const applyPattern = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  settings: PatternSettings,
  issue: AssetTextureIssue,
  path: string,
  span: SourceSpan,
): boolean => {
  if (
    settings.density.denominator <= 0n ||
    settings.density.numerator < 0n ||
    settings.density.numerator > settings.density.denominator
  ) {
    issue(
      path,
      span,
      'asset.texture.invalid-ratio',
      'Blotch density must be between zero and one.',
    );
    return false;
  }
  if (sampleBudget(regions, 8) === null) {
    issue(
      path,
      span,
      'asset.texture-budget',
      'Texture pattern samples exceed the bounded work budget.',
    );
    return false;
  }
  const selected = roleId(grid, settings.paint);
  if (selected === null) {
    issue(path, span, 'asset.texture.unknown-role', 'Blotch paint role is unavailable.');
    return false;
  }
  const threshold = Number(
    (settings.density.numerator * 0x100000000n) / settings.density.denominator,
  );
  if (settings.density.numerator > 0n && threshold > 0) {
    for (const region of regions) paintPatternRegion(grid, region, settings, selected, threshold);
  }
  return true;
};

const cachedToneColor = (
  grid: PaintGrid,
  cache: (string | undefined)[],
  selected: number,
  tone: PaintTone,
): string => {
  const key = selected * 5 + tone;
  let color = cache[key];
  if (color === undefined) {
    color = toneColor(grid.roles[selected]!, tone);
    cache[key] = color;
  }
  return color;
};

export const gridDetails = (
  grid: PaintGrid,
  owner: string,
  originX: number,
  originY: number,
  emit: EmitDetail,
): boolean => {
  let ordinal = 0;
  const colorCache = new Array<string | undefined>(grid.roles.length * 5);
  for (let row = 0; row < grid.height; row += 1) {
    let column = 0;
    const rowBase = row * grid.width;
    while (column < grid.width) {
      const index = rowBase + column;
      const selected = grid.values[index]!;
      if (selected === 0) {
        column += 1;
        continue;
      }
      const tone = grid.tones[index]!;
      let end = column + 1;
      while (
        end < grid.width &&
        grid.values[rowBase + end] === selected &&
        grid.tones[rowBase + end] === tone
      )
        end += 1;
      if (
        !emit(
          Object.freeze({
            id: owner + ':paint:' + ordinal,
            color: cachedToneColor(grid, colorCache, selected, tone as PaintTone),
            alpha: 255,
            x: originX + column,
            y: originY + row,
            width: end - column,
            height: 1,
          }),
        )
      )
        return false;
      ordinal += 1;
      column = end;
    }
  }
  return true;
};

export const maskFor = (
  id: string,
  origin: readonly [number, number],
  width: number,
  height: number,
  bits: string,
): TextureAlphaMask => Object.freeze({ id, x: origin[0], y: origin[1], width, height, bits });

export type EmitDetail = (detail: TextureCanvasDetail) => boolean;

export interface AtlasLayers {
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly emitDetail: EmitDetail;
  readonly emitMask: (mask: TextureAlphaMask) => boolean;
}

/** Only final runs consume capacity. A curvature split replaces its source run. */
export const createAtlasLayers = (): AtlasLayers => {
  const details: TextureCanvasDetail[] = [];
  const masks: TextureAlphaMask[] = [];
  const append = <T>(layer: T[], value: T): boolean => {
    if (
      layer.length >= PRESERVE_RASTER_MAX_DETAILS ||
      details.length + masks.length >= PRESERVE_RASTER_MAX_TOTAL_DETAILS
    )
      return false;
    layer.push(value);
    return true;
  };
  return {
    details,
    masks,
    emitDetail: (detail) => append(details, detail),
    emitMask: (mask) => append(masks, mask),
  };
};
