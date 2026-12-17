import type {
  ProgramProperty,
  ProgramTextureStampDecl,
  ProgramTextureStampUse,
} from '../../../../project/program/syntax/contract';
import { STAMP_USE_KEYS } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { MAX_TEXTURE_WORK } from '../../../../textures/limits';
import { applyPrimitive, primitiveWork } from '../../../../textures/shape/mask';

import {
  TextureReporter,
  propertyIssue,
  TextureExpressionContext,
  properties,
  readIntegerValue,
  readTexelVector,
} from './contract';
import { PaletteRole, readRole } from './palette';
import {
  TextureRegion,
  TextureStampCell,
  TextureStamp,
  PaintGrid,
  roleId,
  paint,
  paintStamp,
} from './raster';

// ── Stamps preparation & placement ───────────────────────────────────────────────────────────

const prepareSingleStamp = (
  declaration: ProgramTextureStampDecl,
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): TextureStamp | null => {
  const { source, span, id } = declaration;
  if (source.kind !== 'inline') {
    report.report(span, 'asset.texture.invalid-stamp', 'Unresolved stamp definition.');
    return null;
  }
  const { width, height, layers } = source;
  const work = layers.reduce((sum, { primitive }) => sum + primitiveWork(primitive), 0);
  if (width * height * work > MAX_TEXTURE_WORK) {
    report.report(
      span,
      'asset.texture.invalid-stamp',
      'Stamp exceeds the texture sampling budget.',
    );
    return null;
  }
  const cells = Array<TextureStampCell | null>(width * height).fill(null);
  for (const { primitive, fill: fillExpr } of layers) {
    const role = readRole(fillExpr, palette, false, report.path, propertyIssue(report), span);
    if (!role) return null;
    if (
      !applyPrimitive(primitive, cells, Object.freeze({ role: role.name }), null, width, height, 1)
    ) {
      report.report(
        span,
        'asset.texture.invalid-stamp',
        'Stamp layer ' + primitive.id + ' covers no texels.',
      );
      return null;
    }
  }
  if (!cells.some(Boolean)) {
    report.report(span, 'asset.texture.invalid-stamp', 'Stamp covers no texels.');
    return null;
  }
  return Object.freeze({
    id,
    width,
    height,
    cells: Object.freeze(cells),
    span,
  });
};

export const prepareStamps = (
  declarations: readonly ProgramTextureStampDecl[],
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): ReadonlyMap<string, TextureStamp> | null => {
  const result = new Map<string, TextureStamp>();
  let valid = true;
  const sorted = [...declarations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const declaration of sorted) {
    if (typeof declaration.id !== 'string' || result.has(declaration.id)) {
      report.report(
        declaration.span,
        'asset.texture.duplicate-stamp',
        'Texture stamp identifiers must be unique.',
      );
      valid = false;
      continue;
    }
    const stamp = prepareSingleStamp(declaration, palette, report);
    if (stamp === null) valid = false;
    else result.set(declaration.id, stamp);
  }
  return valid ? result : null;
};

const STAMP_ANCHORS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  top_left: [0, 0],
  top: [0.5, 0],
  top_right: [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  bottom_left: [0, 1],
  bottom: [0.5, 1],
  bottom_right: [1, 1],
});

type StampFlip = 'none' | 'x' | 'y' | 'xy';
const STAMP_FLIPS = new Set<string>(['none', 'x', 'y', 'xy']);

const applyStampAnchor = (
  x: number,
  y: number,
  anchor: ProgramProperty,
  region: TextureRegion,
  stamp: TextureStamp,
  report: TextureReporter,
): readonly [number, number] | null => {
  const alignment =
    anchor.value.kind === 'name' &&
    Object.prototype.hasOwnProperty.call(STAMP_ANCHORS, anchor.value.value)
      ? STAMP_ANCHORS[anchor.value.value]
      : undefined;
  if (alignment === undefined) {
    report.report(
      anchor.value.span,
      'asset.texture.invalid-anchor',
      'Stamp anchor must name one of the nine face-local anchors.',
    );
    return null;
  }
  const shiftedX = x + (region.width - stamp.width) * alignment[0];
  const shiftedY = y + (region.height - stamp.height) * alignment[1];
  if (!Number.isSafeInteger(shiftedX) || !Number.isSafeInteger(shiftedY)) {
    report.report(
      anchor.value.span,
      'asset.texture.stamp-off-grid',
      'Centered stamp placement must land on exact integer pixels; change face or stamp parity.',
    );
    return null;
  }
  return [shiftedX, shiftedY];
};

interface ProtectPolicy {
  readonly padding: number;
  readonly protectCells: boolean;
  readonly freezeRect: boolean;
}

const readProtectPolicy = (
  protect: ProgramProperty | undefined,
  region: TextureRegion,
  context: TextureExpressionContext,
  report: TextureReporter,
  fallback: SourceSpan,
): ProtectPolicy | null => {
  if (protect === undefined) return { padding: 0, protectCells: true, freezeRect: false };
  const evaluated = context.evaluateChoice(protect.value, 'bool', 'texel');
  if (evaluated?.kind === 'boolean')
    return { padding: 0, protectCells: evaluated.value, freezeRect: false };
  const margin = readIntegerValue(
    evaluated,
    'texel',
    report.path,
    propertyIssue(report),
    protect.value.span ?? protect.span,
  );
  if (margin === null) return null;
  if (margin < 0n || margin > BigInt(Math.max(region.width, region.height))) {
    report.report(
      protect.value.span ?? fallback,
      'asset.texture.invalid-protection',
      'Stamp protection requires a boolean or nonnegative integral texel margin bounded by its face.',
    );
    return null;
  }
  return { padding: Number(margin), protectCells: true, freezeRect: true };
};

const resolveStampPlacement = (
  entries: ReadonlyMap<string, ProgramProperty>,
  statement: ProgramTextureStampUse,
  region: TextureRegion,
  stamp: TextureStamp,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{
  readonly coords: readonly [number, number];
  readonly flip: StampFlip;
  readonly positionSpan: SourceSpan;
}> | null => {
  const at = entries.get('at');
  const anchor = entries.get('anchor');
  const offset = entries.get('offset');
  const validPair =
    (at !== undefined && anchor === undefined && offset === undefined) ||
    (at === undefined && anchor !== undefined && offset !== undefined);
  if (!validPair) {
    report.report(
      statement.span,
      'asset.texture.stamp-placement',
      'Stamp placement requires exactly at or the pair anchor and offset.',
    );
    return null;
  }
  const position = at ?? offset!;
  const flipEntry = entries.get('flip');
  let flip: StampFlip = 'none';
  if (flipEntry !== undefined) {
    if (flipEntry.value.kind === 'name' && STAMP_FLIPS.has(flipEntry.value.value)) {
      flip = flipEntry.value.value as StampFlip;
    } else {
      report.report(
        flipEntry.value.span ?? statement.span,
        'asset.texture.invalid-flip',
        'Stamp flip must be one of none, x, y, or xy.',
      );
      return null;
    }
  }
  const delta = readTexelVector(
    position.value,
    context,
    2,
    report.path,
    propertyIssue(report),
    position.span,
  );
  if (delta === null) return null;
  const coords =
    anchor === undefined
      ? ([delta[0]!, delta[1]!] as const)
      : applyStampAnchor(delta[0]!, delta[1]!, anchor, region, stamp, report);
  return coords === null ? null : { coords, flip, positionSpan: position.value.span };
};

const paintSingleStampCell = (
  grid: PaintGrid,
  region: TextureRegion,
  tx: number,
  ty: number,
  roleName: string,
  palette: ReadonlyMap<string, PaletteRole>,
  protectCells: boolean,
  report: TextureReporter,
  span: SourceSpan,
): void => {
  const selected = readRole(
    { kind: 'name', value: roleName, span },
    palette,
    false,
    report.path,
    propertyIssue(report),
    span,
  );
  const id = selected === null ? null : roleId(grid, selected.name);
  if (id === null) return;
  if (protectCells) paintStamp(grid, region.x + tx, region.y + ty, id, 2);
  else paint(grid, region.x + tx, region.y + ty, id, 2);
};

const paintStampCells = (
  grid: PaintGrid,
  region: TextureRegion,
  x: number,
  y: number,
  stamp: TextureStamp,
  flip: StampFlip,
  palette: ReadonlyMap<string, PaletteRole>,
  protectCells: boolean,
  report: TextureReporter,
  span: SourceSpan,
): void => {
  const flipX = flip === 'x' || flip === 'xy';
  const flipY = flip === 'y' || flip === 'xy';
  for (let row = 0; row < stamp.height; row += 1) {
    const targetRow = flipY ? stamp.height - 1 - row : row;
    for (let column = 0; column < stamp.width; column += 1) {
      const cell = stamp.cells[row * stamp.width + column];
      if (cell === null) continue;
      const targetColumn = flipX ? stamp.width - 1 - column : column;
      paintSingleStampCell(
        grid,
        region,
        x + targetColumn,
        y + targetRow,
        cell.role,
        palette,
        protectCells,
        report,
        span,
      );
    }
  }
};

export const stampUse = (
  statement: ProgramTextureStampUse,
  region: TextureRegion,
  stamps: ReadonlyMap<string, TextureStamp>,
  context: TextureExpressionContext,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): void => {
  const stamp = stamps.get(statement.id);
  if (stamp === undefined) {
    report.report(
      statement.span,
      'asset.texture.unknown-stamp',
      'Unknown texture stamp "' + statement.id + '".',
    );
    return;
  }
  const entries = properties(
    statement.properties,
    STAMP_USE_KEYS,
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return;
  const resolved = resolveStampPlacement(entries, statement, region, stamp, context, report);
  if (resolved === null) return;
  const policy = readProtectPolicy(entries.get('protect'), region, context, report, statement.span);
  if (policy === null) return;
  const [x, y] = resolved.coords;
  if (
    x - policy.padding < 0 ||
    y - policy.padding < 0 ||
    x + stamp.width + policy.padding > region.width ||
    y + stamp.height + policy.padding > region.height
  ) {
    report.report(
      resolved.positionSpan,
      'asset.texture.stamp-out-of-bounds',
      'Stamp placement and its protection margin must fit entirely within the owning face.',
    );
    return;
  }
  if (policy.freezeRect) {
    for (let row = y - policy.padding; row < y + stamp.height + policy.padding; row += 1) {
      for (let col = x - policy.padding; col < x + stamp.width + policy.padding; col += 1) {
        grid.fixed[(region.y + row) * grid.width + region.x + col] = 1;
      }
    }
  }
  paintStampCells(
    grid,
    region,
    x,
    y,
    stamp,
    resolved.flip,
    palette,
    policy.protectCells,
    report,
    statement.span,
  );
};
