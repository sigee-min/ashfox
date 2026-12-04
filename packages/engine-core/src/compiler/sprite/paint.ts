import type { SpriteDocument, SpriteGrain, SpriteLayer } from '../../project/sprite/contract';
import { buildProtectedMask, toCanonicalRaster } from './alpha';
import {
  baseInfo,
  paintPatch,
  paintRowGrid,
  paintShadedRegion,
  resolveMaskGrid,
  SILHOUETTE,
  writeCell,
  type Canvas,
  type Stage,
} from './canvas';
import type { SpriteAuthoringTelemetry, SpritePixelEvidence } from './contract';
import { computeInnerRimCells, computeOutlineCells } from './outline';
import { type FiveToneRamp } from './ramp';
import { rasterizeShapeMask } from './shapes';

const applyFillOrPattern = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'fill' | 'pattern' }>,
  owner: SpritePixelEvidence,
): void => {
  const flatShade = { form: 'flat' as const, light: 'top_left' as const, contrast: 0, specular: 0 };
  const grain: SpriteGrain =
    layer.op === 'fill' ? layer.grain : { mode: 'none', amount: 0, seed: 0 };
  const mask = new Uint8Array(canvas.width * canvas.height);
  for (let i = 0; i < mask.length; i += 1) {
    mask[i] = layer.op === 'fill' || layer.clip === 'canvas' || canvas.cells[i] !== null ? 1 : 0;
  }
  paintShadedRegion(
    canvas,
    mask,
    0,
    0,
    canvas.width,
    canvas.height,
    layer.material,
    flatShade,
    grain,
    layer.pattern,
    null,
    owner,
    layer.op === 'pattern',
    layer.alpha ?? 1,
  );
};

const applyOutline = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'outline' }>,
  owner: SpritePixelEvidence,
): void => {
  const outlineCells = computeOutlineCells(
    canvas.cells,
    canvas.width,
    canvas.height,
    layer,
    canvas.doc.item.palette,
  );
  const rimCells = layer.inner_rim
    ? computeInnerRimCells(canvas.cells, canvas.width, canvas.height)
    : [];
  for (const cell of outlineCells) {
    canvas.outlinePixels += 1;
    writeCell(
      canvas,
      cell.x,
      cell.y,
      canvas.stage === 'silhouette' ? SILHOUETTE : cell.color,
      owner,
    );
  }
  for (const cell of rimCells) {
    canvas.hasRimHighlight = true;
    if (canvas.stage === 'final') writeCell(canvas, cell.x, cell.y, cell.color, owner);
  }
};

const applyErase = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'erase' }>,
  owner: SpritePixelEvidence,
): void => {
  if (layer.shape) {
    const mask = rasterizeShapeMask(layer.shape, canvas.width, canvas.height, 'none');
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < canvas.width; x += 1) {
        if (mask[y * canvas.width + x]) writeCell(canvas, x, y, null, owner);
      }
    }
    return;
  }
  paintRowGrid(canvas, layer.rows!, layer.at![0], layer.at![1], 'none', null, owner);
};

const applyShapeOrPartLayer = (
  canvas: Canvas,
  layer: Extract<SpriteLayer, { readonly op: 'shape' | 'part' }>,
  owner: SpritePixelEvidence,
): void => {
  if (layer.op === 'shape') {
    const mask = rasterizeShapeMask(layer.shape, canvas.width, canvas.height, layer.mirror);
    if (layer.clip === 'occupied') {
      for (let i = 0; i < mask.length; i += 1) if (canvas.cells[i] === null) mask[i] = 0;
    }
    paintShadedRegion(
      canvas,
      mask,
      0,
      0,
      canvas.width,
      canvas.height,
      layer.material,
      layer.shade,
      layer.grain,
      layer.pattern,
      null,
      owner,
      false,
      layer.alpha ?? 1,
      layer.feather ?? 0,
    );
    return;
  }
  const maskDef = canvas.masks.get(layer.mask)!;
  const { grid, w, h } = resolveMaskGrid(maskDef, layer.mirror);
  const prot = buildProtectedMask(layer.patches, w, h);
  paintShadedRegion(
    canvas,
    grid,
    layer.at[0],
    layer.at[1],
    w,
    h,
    layer.material,
    layer.shade,
    layer.grain,
    layer.pattern,
    prot,
    owner,
    false,
    layer.alpha ?? 1,
    layer.feather ?? 0,
  );
  if (canvas.stage === 'final') {
    layer.patches.forEach((p, k) =>
      paintPatch(canvas, layer.at[0], layer.at[1], p, `${owner.pointer}/patches/${k}`),
    );
  }
};

const applyLayer = (canvas: Canvas, layer: SpriteLayer, index: number): void => {
  const owner = baseInfo(layer, `/item/layers/${index}`);
  if (layer.op === 'fill' || layer.op === 'pattern')
    return applyFillOrPattern(canvas, layer, owner);
  if (layer.op === 'outline') return applyOutline(canvas, layer, owner);
  if (layer.op === 'erase') return applyErase(canvas, layer, owner);
  if (layer.op === 'paint') {
    return paintRowGrid(
      canvas,
      layer.rows,
      layer.at[0],
      layer.at[1],
      'none',
      layer.colors,
      owner,
      layer.alpha ?? 1,
      layer,
    );
  }
  if (layer.op === 'stamp') {
    const stamp = canvas.stamps.get(layer.stamp)!;
    return paintRowGrid(
      canvas,
      stamp.rows,
      layer.at[0],
      layer.at[1],
      layer.flip,
      layer.colors,
      owner,
      layer.alpha ?? 1,
    );
  }
  applyShapeOrPartLayer(canvas, layer, owner);
};

/** Evaluates all layers of a sprite document into a raster, pixel evidence, and telemetry. */
export const paintSprite = (
  doc: SpriteDocument,
  stage: Stage,
  ramps: ReadonlyMap<string, FiveToneRamp>,
) => {
  const [width, height] = doc.item.canvas;
  const wrap = doc.item.profile === 'tile';
  const canvas: Canvas = {
    doc,
    width,
    height,
    wrap,
    stage,
    ramps,
    masks: new Map(doc.masks.map((m) => [m.id, m])),
    stamps: new Map(doc.stamps.map((s) => [s.id, s])),
    pixelCtx: {
      width,
      height,
      wrap,
      shadeOnly: stage === 'shade',
      silhouetteHex: stage === 'silhouette' ? SILHOUETTE : null,
      ramps,
    },
    cells: Array(width * height).fill(null),
    evidence: Array(width * height).fill(null),
    authoredPatternPixels: 0,
    outlinePixels: 0,
    hasRimHighlight: false,
    materialsUsed: new Set(),
  };
  doc.item.layers.forEach((layer, idx) => applyLayer(canvas, layer, idx));
  const opaquePixels = canvas.cells.reduce((n, c) => n + (c === null ? 0 : 1), 0);
  const telemetry: SpriteAuthoringTelemetry = Object.freeze({
    width,
    height,
    profile: doc.item.profile,
    opaquePixels,
    layerCount: doc.item.layers.length,
    authoredPatternPixels: canvas.authoredPatternPixels,
    outlinePixels: canvas.outlinePixels,
    materialCount: canvas.materialsUsed.size,
    hasRimHighlight: canvas.hasRimHighlight,
  });
  return {
    raster: toCanonicalRaster(canvas.cells, width, height),
    evidence: Object.freeze(canvas.evidence.map((e) => e && Object.freeze(e))),
    telemetry,
  };
};
