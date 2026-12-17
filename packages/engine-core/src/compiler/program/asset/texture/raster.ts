import { faceTexelToLocal } from '../../../../model/faceTexel';
import type { GrainMode } from '../../../../model/telemetry';
import type { TextureAlphaMask, TextureCanvasDetail } from '../../../../model/texture';
import type {
  ProgramProperty,
  ProgramTextureChart,
} from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import {
  MAX_TEXTURE_WORK,
  PRESERVE_RASTER_MAX_DETAILS,
  PRESERVE_RASTER_MAX_TOTAL_DETAILS,
} from '../../../../textures/limits';

import {
  SceneObb,
  AssetTextureIssue,
  TextureReporter,
  propertyIssue,
  ClusterDensity,
  Point3,
  coatGrain,
  coherentValue,
  hashText,
} from './contract';
import { PaletteRole, readRole } from './palette';

// ── PaintGrid, regions, raster primitives, and atlas layers ──────────────────────────────────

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
  readonly fixed: Uint8Array;
  readonly ao: Uint8Array;
}

export interface PatternSettings {
  readonly paint: string;
  readonly scale: readonly [number, number, number];
  readonly density: ClusterDensity;
  readonly phase: number;
}

export interface TextureSceneContext {
  readonly obbs: readonly SceneObb[];
  readonly byChart: ReadonlyMap<string, readonly SceneObb[]>;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly worldPointFor: (
    chartId: string,
    region: TextureRegion,
    x: number,
    y: number,
  ) => readonly [number, number, number];
}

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
    fixed: new Uint8Array(width * height),
    ao: new Uint8Array(width * height),
  });
};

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

const inGridBounds = (grid: PaintGrid, x: number, y: number): boolean =>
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
  if (!inGridBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
  const index = y * grid.width + x;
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
  if (!inGridBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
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

const makeBoxFaceRegion = (
  direction: FaceDirection,
  x: number,
  y: number,
  regionWidth: number,
  regionHeight: number,
  texels: readonly [number, number, number],
  density: 1 | 2 | 4,
  boxSize: readonly [number, number, number],
): TextureRegion =>
  Object.freeze({
    x,
    y,
    width: regionWidth,
    height: regionHeight,
    direction,
    density,
    boxSize,
    pointAt: (px: number, py: number) => {
      const point = faceTexelToLocal(
        direction,
        [0, 0, 0],
        texels,
        (px + 0.5) / regionWidth,
        (py + 0.5) / regionHeight,
      );
      return [
        Math.min(texels[0] - 1, Math.floor(point[0])),
        Math.min(texels[1] - 1, Math.floor(point[1])),
        Math.min(texels[2] - 1, Math.floor(point[2])),
      ] as const;
    },
  });

export const boxRegions = (
  size: readonly [number, number, number],
  density: 1 | 2 | 4 = 1,
): readonly TextureRegion[] | null => {
  if (size.length !== 3 || !size.every((value) => Number.isSafeInteger(value) && value > 0)) {
    return null;
  }
  const width = size[0] * density;
  const height = size[1] * density;
  const depth = size[2] * density;
  const texels: readonly [number, number, number] = [width, height, depth];
  return Object.freeze([
    makeBoxFaceRegion('north', depth, depth, width, height, texels, density, size),
    makeBoxFaceRegion('south', depth + width + depth, depth, width, height, texels, density, size),
    makeBoxFaceRegion('east', depth + width, depth, depth, height, texels, density, size),
    makeBoxFaceRegion('west', 0, depth, depth, height, texels, density, size),
    makeBoxFaceRegion('up', depth, 0, width, depth, texels, density, size),
    makeBoxFaceRegion('down', depth + width, 0, width, depth, texels, density, size),
  ]);
};

export const sampleBudget = (
  regions: readonly Pick<TextureRegion, 'width' | 'height'>[],
  cost: number,
): number | null => {
  let total = 0;
  for (const region of regions) {
    const size = region.width * region.height;
    if (!Number.isSafeInteger(size) || size < 0 || total > MAX_TEXTURE_WORK - size * cost) {
      return null;
    }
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
    const role = grid.roles[selected]!;
    color = role.kind === 'color' ? role.color : role.tones[tone];
    cache[key] = color;
  }
  return color;
};

export type EmitDetail = (detail: TextureCanvasDetail) => boolean;

const emitGridRow = (
  grid: PaintGrid,
  row: number,
  owner: string,
  originX: number,
  originY: number,
  colorCache: (string | undefined)[],
  emit: EmitDetail,
  ordinal: number,
): number | null => {
  let column = 0;
  let nextOrdinal = ordinal;
  const rowBase = row * grid.width;
  while (column < grid.width) {
    const selected = grid.values[rowBase + column]!;
    if (selected === 0) {
      column += 1;
      continue;
    }
    const tone = grid.tones[rowBase + column]!;
    let end = column + 1;
    while (
      end < grid.width &&
      grid.values[rowBase + end] === selected &&
      grid.tones[rowBase + end] === tone
    ) {
      end += 1;
    }
    const ok = emit(
      Object.freeze({
        id: owner + ':paint:' + nextOrdinal,
        color: cachedToneColor(grid, colorCache, selected, tone as PaintTone),
        alpha: 255,
        x: originX + column,
        y: originY + row,
        width: end - column,
        height: 1,
      }),
    );
    if (!ok) return null;
    nextOrdinal += 1;
    column = end;
  }
  return nextOrdinal;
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
    const next = emitGridRow(grid, row, owner, originX, originY, colorCache, emit, ordinal);
    if (next === null) return false;
    ordinal = next;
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

export interface AtlasLayers {
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly emitDetail: EmitDetail;
  readonly emitMask: (mask: TextureAlphaMask) => boolean;
}

export const createAtlasLayers = (): AtlasLayers => {
  const details: TextureCanvasDetail[] = [];
  const masks: TextureAlphaMask[] = [];
  const append = <T>(layer: T[], value: T): boolean => {
    if (
      layer.length >= PRESERVE_RASTER_MAX_DETAILS ||
      details.length + masks.length >= PRESERVE_RASTER_MAX_TOTAL_DETAILS
    ) {
      return false;
    }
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

// ── Face operations & grain ──────────────────────────────────────────────────────────────────

const GRAIN_MODES = new Set<string>([
  'clustered',
  'soft',
  'fur',
  'wood',
  'cloth',
  'brushed',
  'none',
]);

export const readGrainModeProperty = (
  statements: readonly ProgramTextureChart['statements'][number][],
  report: TextureReporter,
): GrainMode | null | undefined => {
  const props = statements.filter(
    (entry): entry is ProgramProperty => entry.kind === 'property' && entry.name === 'grain',
  );
  if (props.length === 0) return undefined;
  if (props.length > 1) {
    report.report(props[1]!.span, 'asset.texture.duplicate-property', 'Duplicate grain property.');
    return null;
  }
  const value = props[0]!.value;
  if (value.kind === 'name' && GRAIN_MODES.has(value.value)) return value.value as GrainMode;
  report.report(
    value.span,
    'asset.texture.invalid-grain',
    'Grain must be clustered, soft, fur, wood, cloth, brushed, or none.',
  );
  return null;
};

export const applyFaceFill = (
  fillProp: ProgramProperty,
  region: TextureRegion,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const role = readRole(
    fillProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    fillProp.span,
  );
  const id = role === null ? null : roleId(grid, role.name);
  if (id === null) return false;
  fill(grid, region.x, region.y, region.width, region.height, id, 2);
  return true;
};

export const copyMirroredFace = (
  mirrorProp: ProgramProperty,
  targetDir: string,
  targetRegion: TextureRegion,
  regions: readonly TextureRegion[],
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const value = mirrorProp.value;
  if (value.kind !== 'name' || value.value === targetDir) {
    report.report(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror must name a distinct face direction.',
    );
    return false;
  }
  const sourceRegion = regions.find((candidate) => candidate.direction === value.value);
  if (sourceRegion === undefined) {
    report.report(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror target has no geometry-owned region.',
    );
    return false;
  }
  if (sourceRegion.width !== targetRegion.width || sourceRegion.height !== targetRegion.height) {
    report.report(
      value.span,
      'asset.texture.invalid-mirror',
      'Mirrored faces must have identical texel dimensions.',
    );
    return false;
  }
  for (let y = 0; y < targetRegion.height; y += 1) {
    for (let x = 0; x < targetRegion.width; x += 1) {
      const srcIdx =
        (sourceRegion.y + y) * grid.width + (sourceRegion.x + sourceRegion.width - 1 - x);
      const dstIdx = (targetRegion.y + y) * grid.width + (targetRegion.x + x);
      if (grid.gradientSide) grid.gradientSide[dstIdx] = grid.gradientSide[srcIdx]!;
      grid.values[dstIdx] = grid.values[srcIdx]!;
      grid.tones[dstIdx] = grid.tones[srcIdx]!;
      grid.fixed[dstIdx] = grid.fixed[srcIdx]!;
      grid.ao[dstIdx] = grid.ao[srcIdx]!;
    }
  }
  return true;
};

const UINT32 = 0x100000000;
const HALF_UINT32 = UINT32 / 2;

const grainQuantization = (
  anchor: PaintTone,
): Readonly<{
  readonly offset: number;
  readonly thresholds: readonly number[];
}> => {
  if (anchor === 4) return { offset: 2, thresholds: [0.29, 0.68] };
  if (anchor === 3) return { offset: 2, thresholds: [0.25, 0.65] };
  if (anchor === 1) return { offset: 0, thresholds: [0.35, 0.75] };
  if (anchor === 0) return { offset: 0, thresholds: [0.29, 0.72] };
  return { offset: 1, thresholds: [0.28, 0.72] };
};

const rawGrainToneAt = (point: Point3, seed: number, anchor: PaintTone): PaintTone => {
  const coherent = coherentValue(point, [3, 3, 3], seed, 211);
  const micro = coherentValue(point, [2, 2, 2], seed, 307);
  const score =
    anchor === 2
      ? HALF_UINT32 + ((coherent - HALF_UINT32) * 3) / 2
      : HALF_UINT32 + ((micro - HALF_UINT32) * 5) / 2;
  const normalized = Math.max(0, Math.min(UINT32 - 1, score)) / UINT32;
  const range = grainQuantization(anchor);
  for (let tone = 0; tone < range.thresholds.length; tone += 1) {
    if (normalized < range.thresholds[tone]!) return (range.offset + tone) as PaintTone;
  }
  return (range.offset + range.thresholds.length) as PaintTone;
};

const eligibleForGrain = (role: PaletteRole | undefined): boolean =>
  role?.kind === 'ramp' && role.shadow !== role.light;

const neighborToneRange = (
  current: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
): Readonly<{ readonly min: number; readonly max: number }> | null => {
  let min = 4;
  let max = 0;
  let count = 0;
  const offsets: readonly (readonly [number, number])[] = [
    [x - 1, y],
    [x + 1, y],
    [x, y - 1],
    [x, y + 1],
  ];
  for (const [nx, ny] of offsets) {
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
    const neighbor = ny * width + nx;
    if (mask[neighbor] === 0) continue;
    min = Math.min(min, current[neighbor]!);
    max = Math.max(max, current[neighbor]!);
    count += 1;
  }
  return count === 0 ? null : { min, max };
};

const relaxGrainCell = (
  current: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  preserveBoundary: boolean,
): number => {
  const index = y * width + x;
  if (mask[index] === 0) return current[index]!;
  if (preserveBoundary && (x === 0 || y === 0 || x === width - 1 || y === height - 1)) {
    return current[index]!;
  }
  const range = neighborToneRange(current, mask, width, height, x, y);
  if (range === null) return current[index]!;
  const low = range.max - 1;
  const high = range.min + 1;
  return low <= high
    ? Math.max(low, Math.min(high, current[index]!))
    : Math.round((low + high) / 2);
};

const relaxGrain = (
  source: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  preserveBoundary: boolean,
): Uint8Array => {
  let current: Uint8Array<ArrayBufferLike> = source;
  let next: Uint8Array<ArrayBufferLike> = new Uint8Array(source.length);
  for (let pass = 0; pass < 3; pass += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        next[y * width + x] = relaxGrainCell(current, mask, width, height, x, y, preserveBoundary);
      }
    }
    const previous = current;
    current = next;
    next = previous;
  }
  return current;
};

const grainRegionWriteBack = (
  region: TextureRegion,
  grid: PaintGrid,
  mask: Uint8Array,
  values: Uint8Array,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const local = y * region.width + x;
      if (mask[local] === 0) continue;
      const index = (region.y + y) * grid.width + region.x + x;
      const anchor = grid.tones[index]!;
      grid.tones[index] = (
        anchor === 2 ? Math.max(1, Math.min(3, values[local]!)) : values[local]!
      ) as PaintTone;
    }
  }
};

const grainRegion = (region: TextureRegion, grid: PaintGrid, seed: number): void => {
  const size = region.width * region.height;
  const raw = new Uint8Array(size);
  const mask = new Uint8Array(size);
  let firstAnchor: PaintTone | undefined;
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[index] !== 0 || !eligibleForGrain(grid.roles[grid.values[index]!])) continue;
      const local = y * region.width + x;
      mask[local] = 1;
      const anchor = grid.tones[index] as PaintTone;
      firstAnchor ??= anchor;
      raw[local] = rawGrainToneAt(region.pointAt(x, y), seed, anchor);
    }
  }
  if (firstAnchor === undefined) return;
  const values =
    firstAnchor === 2
      ? relaxGrain(raw, mask, region.width, region.height, region.direction !== undefined)
      : raw;
  grainRegionWriteBack(region, grid, mask, values);
};

const DIRECTIONAL_SCALES: Readonly<
  Record<'wood' | 'cloth' | 'brushed', readonly [number, number, number]>
> = {
  wood: [4, 1, 4],
  cloth: [2, 2, 2],
  brushed: [3, 1, 3],
};

const DIRECTIONAL_STREAMS: Readonly<Record<'wood' | 'cloth' | 'brushed', number>> = {
  wood: 601,
  cloth: 701,
  brushed: 809,
};

const directionalDeltaAt = (
  region: TextureRegion,
  x: number,
  y: number,
  seed: number,
  mode: 'soft' | 'fur' | 'wood' | 'cloth' | 'brushed',
): number => {
  if (mode === 'soft' || mode === 'fur') {
    const value = coatGrain(region.pointAt(x, y), seed, mode === 'fur');
    return value < -0.43 ? -1 : value > 0.43 ? 1 : 0;
  }
  if (mode === 'cloth' && ((x + y) & 1) === 1) return 0;
  const norm =
    coherentValue(region.pointAt(x, y), DIRECTIONAL_SCALES[mode], seed, DIRECTIONAL_STREAMS[mode]) /
    UINT32;
  const cut = mode === 'cloth' ? 0.22 : 0.2;
  return norm < cut ? -1 : norm > 1 - cut ? 1 : 0;
};

const directionalGrainRegion = (
  region: TextureRegion,
  grid: PaintGrid,
  seed: number,
  mode: 'soft' | 'fur' | 'wood' | 'cloth' | 'brushed',
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[index] !== 0 || !eligibleForGrain(grid.roles[grid.values[index]!])) continue;
      const delta = directionalDeltaAt(region, x, y, seed, mode);
      if (delta !== 0) {
        grid.tones[index] = Math.max(0, Math.min(4, grid.tones[index]! + delta)) as PaintTone;
      }
    }
  }
};

export const applyGrainModes = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  modeFor: (region: TextureRegion) => GrainMode,
  seed: number,
  paintKey: string,
  path: string,
  span: SourceSpan,
  issue: AssetTextureIssue,
): boolean => {
  const active = regions.filter(
    (region) => region.width * region.height > 4 && modeFor(region) !== 'none',
  );
  if (sampleBudget(active, 24) === null) {
    issue(path, span, 'asset.texture-budget', 'Clustered grain exceeds the bounded work budget.');
    return false;
  }
  const finalSeed = (seed ^ hashText(paintKey)) >>> 0;
  for (const region of active) {
    const mode = modeFor(region);
    if (mode === 'clustered') grainRegion(region, grid, finalSeed);
    else if (mode !== 'none') directionalGrainRegion(region, grid, finalSeed, mode);
  }
  return true;
};

const applyRegionVoxelTone = (grid: PaintGrid, region: TextureRegion): void => {
  const tone: PaintTone = region.direction === 'up' ? 4 : region.direction === 'down' ? 0 : 2;
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[index] === 0 && grid.roles[grid.values[index]!]?.kind === 'ramp') {
        paint(grid, region.x + x, region.y + y, grid.values[index]!, tone);
      }
    }
  }
};

export const applyVoxelTone = (grid: PaintGrid, regions: readonly TextureRegion[]): void => {
  for (const region of regions) applyRegionVoxelTone(grid, region);
};
