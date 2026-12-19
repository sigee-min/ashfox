import type { ObbBasis, TransformLink } from '../../../math/obb';
import type { CylinderLayoutShape } from '../../../model/cylinderLayout';
import { faceTexelToLocal } from '../../../model/faceTexel';
import type { Vec3 } from '../../../model/identity';
import type { GrainMode, TextureAuthoringTelemetry } from '../../../model/telemetry';
import type { TextureAlphaMask, TextureAsset, TextureCanvasDetail } from '../../../model/texture';
import type {
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureStampDecl,
  ProgramTextureStampUse,
} from '../../../project/program/syntax/contract';
import { STAMP_USE_KEYS } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { MAX_TEXTURE_WORK } from '../../../textures/limits';
import { applyPrimitive, primitiveWork } from '../../../textures/shape/mask';
import { forEachRect, freezeDetailSpan, hasRectMargin, inBounds } from '../../rasterKernel';
import type { AssetSymbolId } from './ir';
import {
  properties,
  readEnumOption,
  readIntegerValue,
  readRole,
  readTexelVector,
  requireBudget,
  type PaletteRole,
  type TextureExpressionContext,
  type TextureReporter,
} from './textureBinding';
import { computeClusteredGrain, directionalDeltaAt, GRAIN_SKIP, hashText } from './textureGrain';

// ── Shared raster, region & plan types ───────────────────────────────────────────────────────

export interface PlaneBasisSpec {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly normal: Vec3;
}
export interface SceneObb extends ObbBasis {
  readonly id: string;
  readonly chartKey: string | null;
  readonly origin: Vec3;
  readonly pivot: Vec3;
  readonly chain: readonly TransformLink[];
  readonly planeBasis?: PlaneBasisSpec;
  readonly cylinder?: CylinderLayoutShape;
}
export interface AssetTextureChartPlan {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly density: 1 | 2 | 4;
  readonly coverage: string | null;
  readonly span: SourceSpan;
}
export interface AssetTexturePlan {
  readonly surfaceSymbol: AssetSymbolId;
  readonly texture: TextureAsset;
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly telemetry?: TextureAuthoringTelemetry;
}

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
export interface TextureStamp {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly cells: readonly (Readonly<{ readonly role: string }> | null)[];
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
export type EmitDetail = (detail: TextureCanvasDetail) => boolean;

// ── Mutable PaintGrid, regions & atlas layers ────────────────────────────────────────────────

export const createPaintGridFactory = (
  palette: ReadonlyMap<string, PaletteRole>,
): PaintGridFactory => {
  const roles: PaletteRole[] = [{ kind: 'color', color: '#000000' }];
  const roleIds = new Map<string, number>();
  for (const name of [...palette.keys()].sort()) {
    roleIds.set(name, roles.length);
    roles.push(palette.get(name)!);
  }
  const lookup = { get: (name: string) => roleIds.get(name) };
  return (width, height) => ({
    width,
    height,
    roles,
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
  return faceTexelToLocal(
    region.direction,
    [0, 0, 0],
    region.boxSize,
    (x + 0.5) / region.width,
    (y + 0.5) / region.height,
  );
};

export const applyAoToGrid = (grid: PaintGrid): void => {
  for (let i = 0; i < grid.ao.length; i += 1) {
    const step = grid.ao[i]!;
    if (step === 0 || grid.fixed[i] !== 0 || grid.roles[grid.values[i]!]?.kind !== 'ramp') continue;
    grid.tones[i] = Math.max(0, grid.tones[i]! - step);
  }
};

export const roleId = (grid: PaintGrid, name: string): number | null =>
  grid.roleIds.get(name) ?? null;

export const readRampRoleId = (
  prop: ProgramProperty,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): number | null => {
  const role = readRole(prop.value, palette, true, report, prop.span);
  return role === null ? null : (grid.roleIds.get(role.name) ?? null);
};

const inGridBounds = (grid: PaintGrid, x: number, y: number): boolean =>
  Number.isSafeInteger(x) && Number.isSafeInteger(y) && inBounds(x, y, grid.width, grid.height);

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

export const fill = (
  grid: PaintGrid,
  x: number,
  y: number,
  width: number,
  height: number,
  role: number,
  tone: PaintTone,
): void => {
  const [x0, y0] = [Math.max(0, x), Math.max(0, y)];
  const [w, h] = [Math.min(grid.width, x + width) - x0, Math.min(grid.height, y + height) - y0];
  if (w > 0 && h > 0)
    forEachRect(x0, y0, w, h, grid.width, (lx, ly) => paint(grid, x0 + lx, y0 + ly, role, tone));
};

export const forEachMutableRampTexel = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  visit: (region: TextureRegion, x: number, y: number, idx: number, roleId: number) => void,
): void => {
  for (const r of regions)
    forEachRect(r.x, r.y, r.width, r.height, grid.width, (x, y, idx) => {
      const rid = grid.values[idx]!;
      if (grid.fixed[idx] === 0 && grid.roles[rid]?.kind === 'ramp') visit(r, x, y, idx, rid);
    });
};

export const shiftRampTone = (
  grid: PaintGrid,
  r: TextureRegion,
  x: number,
  y: number,
  idx: number,
  rid: number,
  delta: number,
): void =>
  paint(
    grid,
    r.x + x,
    r.y + y,
    rid,
    Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone,
  );

export const boxRegions = (
  size: readonly [number, number, number],
  density: 1 | 2 | 4 = 1,
): readonly TextureRegion[] | null => {
  if (size.length !== 3 || !size.every((v) => Number.isSafeInteger(v) && v > 0)) return null;
  const [w, h, d] = [size[0] * density, size[1] * density, size[2] * density];
  const texels: readonly [number, number, number] = [w, h, d];
  const faces: readonly (readonly [FaceDirection, number, number, number, number])[] = [
    ['north', d, d, w, h],
    ['south', d + w + d, d, w, h],
    ['east', d + w, d, d, h],
    ['west', 0, d, d, h],
    ['up', d, 0, w, d],
    ['down', d + w, 0, w, d],
  ];
  return faces.map(([direction, x, y, width, height]) => ({
    x,
    y,
    width,
    height,
    direction,
    density,
    boxSize: size,
    pointAt: (px: number, py: number) => {
      const p = faceTexelToLocal(
        direction,
        [0, 0, 0],
        texels,
        (px + 0.5) / width,
        (py + 0.5) / height,
      );
      return [
        Math.min(texels[0] - 1, Math.floor(p[0])),
        Math.min(texels[1] - 1, Math.floor(p[1])),
        Math.min(texels[2] - 1, Math.floor(p[2])),
      ] as const;
    },
  }));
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
    let col = 0;
    const rowBase = row * grid.width;
    while (col < grid.width) {
      const selected = grid.values[rowBase + col]!;
      if (selected === 0) {
        col += 1;
        continue;
      }
      const tone = grid.tones[rowBase + col]!;
      let end = col + 1;
      while (
        end < grid.width &&
        grid.values[rowBase + end] === selected &&
        grid.tones[rowBase + end] === tone
      )
        end += 1;
      const key = selected * 5 + tone;
      let color = colorCache[key];
      if (color === undefined) {
        const role = grid.roles[selected]!;
        color = colorCache[key] =
          role.kind === 'color' ? role.color : role.tones[tone as PaintTone];
      }
      if (
        !emit(
          freezeDetailSpan(
            `${owner}:paint:${ordinal}`,
            color,
            originX + col,
            originY + row,
            end - col,
            1,
          ),
        )
      )
        return false;
      ordinal += 1;
      col = end;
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
): TextureAlphaMask => ({ id, x: origin[0], y: origin[1], width, height, bits });

// ── Face operations & grain application ──────────────────────────────────────────────────────

const GRAIN_MODES = ['clustered', 'soft', 'fur', 'wood', 'cloth', 'brushed', 'none'] as const;

export const parseGrainMode = (
  prop: ProgramProperty | undefined,
  report: TextureReporter,
): GrainMode | null | undefined =>
  prop === undefined
    ? undefined
    : readEnumOption(
        prop,
        GRAIN_MODES,
        'none',
        'Grain must be clustered, soft, fur, wood, cloth, brushed, or none.',
        report,
        'asset.texture.invalid-grain',
      );

export const readGrainModeProperty = (
  statements: readonly ProgramTextureChart['statements'][number][],
  report: TextureReporter,
): GrainMode | null | undefined => {
  let found: ProgramProperty | undefined;
  for (const entry of statements) {
    if (entry.kind !== 'property' || entry.name !== 'grain') continue;
    if (found !== undefined)
      return report.fail(
        entry.span,
        'asset.texture.duplicate-property',
        'Duplicate grain property.',
      );
    found = entry;
  }
  return parseGrainMode(found, report);
};

export const applyFaceFill = (
  fillProp: ProgramProperty,
  region: TextureRegion,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const id = readRampRoleId(fillProp, palette, grid, report);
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
  if (value.kind !== 'name' || value.value === targetDir)
    return report.reject(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror must name a distinct face direction.',
    );
  const src = regions.find((c) => c.direction === value.value);
  if (src === undefined)
    return report.reject(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror target has no geometry-owned region.',
    );
  if (src.width !== targetRegion.width || src.height !== targetRegion.height)
    return report.reject(
      value.span,
      'asset.texture.invalid-mirror',
      'Mirrored faces must have identical texel dimensions.',
    );
  forEachRect(
    targetRegion.x,
    targetRegion.y,
    targetRegion.width,
    targetRegion.height,
    grid.width,
    (x, y, dstIdx) => {
      const srcIdx = (src.y + y) * grid.width + (src.x + src.width - 1 - x);
      if (grid.gradientSide) grid.gradientSide[dstIdx] = grid.gradientSide[srcIdx]!;
      grid.values[dstIdx] = grid.values[srcIdx]!;
      grid.tones[dstIdx] = grid.tones[srcIdx]!;
      grid.fixed[dstIdx] = grid.fixed[srcIdx]!;
      grid.ao[dstIdx] = grid.ao[srcIdx]!;
    },
  );
  return true;
};

const eligibleForGrain = (role: PaletteRole | undefined): boolean =>
  role?.kind === 'ramp' && role.shadow !== role.light;

export const applyGrainModes = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  modeFor: (region: TextureRegion) => GrainMode,
  seed: number,
  paintKey: string,
  span: SourceSpan,
  report: TextureReporter,
): boolean => {
  const active = regions.filter((r) => r.width * r.height > 4 && modeFor(r) !== 'none');
  if (!requireBudget(active, 24, span, 'Clustered grain exceeds the bounded work budget.', report))
    return false;
  const finalSeed = (seed ^ hashText(paintKey)) >>> 0;
  const isMutable = (idx: number): boolean =>
    grid.fixed[idx] === 0 && eligibleForGrain(grid.roles[grid.values[idx]!]);
  for (const region of active) {
    const mode = modeFor(region);
    if (mode === 'clustered') {
      const tones = computeClusteredGrain(region, grid.width, finalSeed, (idx) =>
        isMutable(idx) ? grid.tones[idx]! : undefined,
      );
      if (tones === null) continue;
      forEachRect(region.x, region.y, region.width, region.height, grid.width, (x, y, idx) => {
        const val = tones[y * region.width + x]!;
        if (val !== GRAIN_SKIP)
          grid.tones[idx] = (
            grid.tones[idx] === 2 ? Math.max(1, Math.min(3, val)) : val
          ) as PaintTone;
      });
    } else if (mode !== 'none') {
      forEachRect(region.x, region.y, region.width, region.height, grid.width, (x, y, idx) => {
        if (!isMutable(idx)) return;
        const delta = directionalDeltaAt(region, x, y, finalSeed, mode);
        if (delta !== 0)
          grid.tones[idx] = Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone;
      });
    }
  }
  return true;
};

export const applyVoxelTone = (grid: PaintGrid, regions: readonly TextureRegion[]): void => {
  forEachMutableRampTexel(grid, regions, (r, x, y, _idx, rid) =>
    paint(grid, r.x + x, r.y + y, rid, r.direction === 'up' ? 4 : r.direction === 'down' ? 0 : 2),
  );
};

// ── Shared pattern application context ───────────────────────────────────────────────────────

export interface PatternApplyCtx {
  readonly statement: Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;
  readonly entries: ReadonlyMap<string, ProgramProperty>;
  readonly chartKey: string;
  readonly regions: readonly TextureRegion[];
  readonly palette: ReadonlyMap<string, PaletteRole>;
  readonly context: TextureExpressionContext;
  readonly grid: PaintGrid;
  readonly scene: TextureSceneContext | undefined;
}

// ── Stamps preparation & placement ───────────────────────────────────────────────────────────

export const prepareStamps = (
  declarations: readonly ProgramTextureStampDecl[],
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): ReadonlyMap<string, TextureStamp> | null => {
  const result = new Map<string, TextureStamp>();
  let valid = true;
  const sorted = [...declarations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { source, span, id } of sorted) {
    const invalid = (msg: string, code = 'asset.texture.invalid-stamp') => {
      report.report(span, code, msg);
      valid = false;
    };
    if (typeof id !== 'string' || result.has(id)) {
      invalid('Texture stamp identifiers must be unique.', 'asset.texture.duplicate-stamp');
      continue;
    }
    if (source.kind !== 'inline') {
      invalid('Unresolved stamp definition.');
      continue;
    }
    const { width, height, layers } = source;
    const work = layers.reduce((sum, { primitive }) => sum + primitiveWork(primitive), 0);
    if (width * height * work > MAX_TEXTURE_WORK) {
      invalid('Stamp exceeds the texture sampling budget.');
      continue;
    }
    const cells = Array<Readonly<{ readonly role: string }> | null>(width * height).fill(null);
    let ok = true;
    for (const { primitive, fill: fillExpr } of layers) {
      const role = readRole(fillExpr, palette, false, report, span);
      if (!role) {
        ok = false;
        break;
      }
      if (!applyPrimitive(primitive, cells, { role: role.name }, null, width, height, 1)) {
        invalid(`Stamp layer ${primitive.id} covers no texels.`);
        ok = false;
        break;
      }
    }
    if (!ok) valid = false;
    else if (!cells.some(Boolean)) invalid('Stamp covers no texels.');
    else result.set(id, { id, width, height, cells, span });
  }
  return valid ? result : null;
};

const STAMP_ANCHORS: Readonly<Record<string, readonly [number, number]>> = {
  top_left: [0, 0],
  top: [0.5, 0],
  top_right: [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  bottom_left: [0, 1],
  bottom: [0.5, 1],
  bottom_right: [1, 1],
};

const readProtectPolicy = (
  protect: ProgramProperty | undefined,
  region: TextureRegion,
  context: TextureExpressionContext,
  report: TextureReporter,
  fallback: SourceSpan,
) => {
  if (protect === undefined) return { padding: 0, protectCells: true, freezeRect: false };
  const evaluated = context.evaluateChoice(protect.value, 'bool', 'texel');
  if (evaluated?.kind === 'boolean')
    return { padding: 0, protectCells: evaluated.value, freezeRect: false };
  const margin = readIntegerValue(evaluated, 'texel', report, protect.value.span ?? protect.span);
  if (margin === null) return null;
  if (margin < 0n || margin > BigInt(Math.max(region.width, region.height)))
    return report.fail(
      protect.value.span ?? fallback,
      'asset.texture.invalid-protection',
      'Stamp protection requires a boolean or nonnegative integral texel margin bounded by its face.',
    );
  return { padding: Number(margin), protectCells: true, freezeRect: true };
};

export const stampUse = (
  statement: ProgramTextureStampUse,
  region: TextureRegion,
  stamps: ReadonlyMap<string, TextureStamp>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): void => {
  const stamp = stamps.get(statement.id);
  if (stamp === undefined)
    return report.report(
      statement.span,
      'asset.texture.unknown-stamp',
      `Unknown texture stamp "${statement.id}".`,
    );
  const entries = properties(statement.properties, STAMP_USE_KEYS, statement.span, report);
  if (entries === null) return;
  const [at, anchor, offset] = [entries.get('at'), entries.get('anchor'), entries.get('offset')];
  if (!((at && !anchor && !offset) || (!at && anchor && offset)))
    return report.report(
      statement.span,
      'asset.texture.stamp-placement',
      'Stamp placement requires exactly at or the pair anchor and offset.',
    );
  const position = at ?? offset!;
  const flip = readEnumOption(
    entries.get('flip'),
    ['none', 'x', 'y', 'xy'] as const,
    'none',
    'Stamp flip must be one of none, x, y, or xy.',
    report,
    'asset.texture.invalid-flip',
  );
  if (flip === null) return;
  const delta = readTexelVector(position.value, context, 2, position.span);
  if (delta === null) return;
  let [x, y] = [delta[0]!, delta[1]!];
  if (anchor !== undefined) {
    const alignment =
      anchor.value.kind === 'name' && Object.hasOwn(STAMP_ANCHORS, anchor.value.value)
        ? STAMP_ANCHORS[anchor.value.value]
        : undefined;
    if (alignment === undefined)
      return report.report(
        anchor.value.span,
        'asset.texture.invalid-anchor',
        'Stamp anchor must name one of the nine face-local anchors.',
      );
    x += (region.width - stamp.width) * alignment[0];
    y += (region.height - stamp.height) * alignment[1];
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y))
      return report.report(
        anchor.value.span,
        'asset.texture.stamp-off-grid',
        'Centered stamp placement must land on exact integer pixels; change face or stamp parity.',
      );
  }
  const policy = readProtectPolicy(entries.get('protect'), region, context, report, statement.span);
  if (policy === null) return;
  if (!hasRectMargin(x, y, stamp.width, stamp.height, region.width, region.height, policy.padding))
    return report.report(
      position.value.span,
      'asset.texture.stamp-out-of-bounds',
      'Stamp placement and its protection margin must fit entirely within the owning face.',
    );
  if (policy.freezeRect) {
    forEachRect(
      region.x + x - policy.padding,
      region.y + y - policy.padding,
      stamp.width + policy.padding * 2,
      stamp.height + policy.padding * 2,
      grid.width,
      (_lx, _ly, idx) => {
        grid.fixed[idx] = 1;
      },
    );
  }
  const flipX = flip === 'x' || flip === 'xy';
  const flipY = flip === 'y' || flip === 'xy';
  forEachRect(0, 0, stamp.width, stamp.height, stamp.width, (col, row, cellIdx) => {
    const cell = stamp.cells[cellIdx];
    if (!cell) return;
    const id = roleId(grid, cell.role);
    if (id === null) return;
    const tx = region.x + x + (flipX ? stamp.width - 1 - col : col);
    const ty = region.y + y + (flipY ? stamp.height - 1 - row : row);
    paint(grid, tx, ty, id, 2);
    if (policy.protectCells && inGridBounds(grid, tx, ty)) grid.fixed[ty * grid.width + tx] = 1;
  });
};
