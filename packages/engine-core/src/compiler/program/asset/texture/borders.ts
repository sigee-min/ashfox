import { paint, sampleBudget, type PaintGrid, type TextureRegion } from './raster';

export type BorderEdges = 'all' | 'top' | 'bottom' | 'sides';

const isHorizontalCap = (region: TextureRegion): boolean =>
  region.direction === 'up' || region.direction === 'down';

const shouldSkipBorderRegion = (
  region: TextureRegion,
  edges: BorderEdges,
  boxChartScope: boolean,
): boolean => boxChartScope && isHorizontalCap(region) && edges !== 'all';

type BorderBand = Pick<TextureRegion, 'x' | 'y' | 'width' | 'height'>;

const borderBands = (
  { x, y, width, height }: TextureRegion,
  trim: number,
  edges: BorderEdges,
): BorderBand[] => {
  const bands: BorderBand[] = [];
  const caps = height > (edges === 'all' ? 2 * trim : trim);
  if (caps && (edges === 'all' || edges === 'top')) {
    bands.push({ x, y, width, height: trim });
  }
  if (caps && (edges === 'all' || edges === 'bottom')) {
    bands.push({ x, y: y + height - trim, width, height: trim });
  }
  if (width > 2 * trim && (edges === 'all' || edges === 'sides')) {
    // Full-width caps own the corners. Suppressed caps leave the entire side available.
    const inset = edges === 'all' && caps ? trim : 0;
    const side = { y: y + inset, width: trim, height: height - 2 * inset };
    bands.push({ x, ...side }, { x: x + width - trim, ...side });
  }
  return bands;
};

export const paintBorders = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  id: number,
  width: number,
  edges: BorderEdges,
): boolean => {
  const bands = regions.flatMap((region) =>
    shouldSkipBorderRegion(region, edges, regions.length > 1)
      ? []
      : borderBands(region, width, edges),
  );
  if (sampleBudget(bands, 1) === null) return false;
  for (const band of bands) {
    for (let y = band.y; y < band.y + band.height; y += 1) {
      for (let x = band.x; x < band.x + band.width; x += 1) {
        paint(grid, x, y, id, 2);
      }
    }
  }
  return true;
};
