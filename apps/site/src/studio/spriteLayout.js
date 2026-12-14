export const NINE_SLICE_PREVIEW_BOUNDS = Object.freeze({
  width: Object.freeze({ min: 80, max: 400, defaultValue: 224 }),
  height: Object.freeze({ min: 64, max: 260, defaultValue: 144 }),
});

export const clampNineSliceAxis = (axis, value) => {
  const bounds = NINE_SLICE_PREVIEW_BOUNDS[axis];
  if (!Number.isFinite(value)) return bounds.defaultValue;
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(value)));
};

// The compiled sprite sidecar is the only 9-slice authority; no invented margins.
const DEFAULT_BASE_SIZE = 32;
const TILE_REPEAT_COUNT = 3;
const TILE_REPEAT_CAP_PX = 360;

export const computeStage2dLayout = ({
  baseWidth,
  baseHeight,
  zoom,
  showTile3x3 = false,
  repeat = TILE_REPEAT_COUNT,
  maxTileGridPx = TILE_REPEAT_CAP_PX,
}) => {
  const width = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : DEFAULT_BASE_SIZE;
  const height = Number.isFinite(baseHeight) && baseHeight > 0 ? baseHeight : DEFAULT_BASE_SIZE;
  const requestedZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const spriteWidth = width * requestedZoom;
  const spriteHeight = height * requestedZoom;
  const maxAxis = Math.max(width, height);
  const cappedScale = Math.floor(maxTileGridPx / (maxAxis * repeat));
  const tileScale = Math.max(1, Math.min(requestedZoom, cappedScale));
  const cellWidth = width * tileScale;
  const cellHeight = height * tileScale;
  const gridWidth = cellWidth * repeat;
  const gridHeight = cellHeight * repeat;
  const pixelSize = showTile3x3 ? tileScale : requestedZoom;

  return {
    spriteWidth,
    spriteHeight,
    tileScale,
    cellWidth,
    cellHeight,
    gridWidth,
    gridHeight,
    pixelSize,
  };
};

