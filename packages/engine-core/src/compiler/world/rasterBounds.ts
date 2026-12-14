export type Point = readonly [number, number, number];

export const rasterBounds = (
  point: Point,
  radius: number,
  gridSize: number,
  size: number,
  cellSize: number,
) => {
  const x = Math.round((point[0] + size * 0.5) / cellSize);
  const z = Math.round((point[2] + size * 0.5) / cellSize);
  const reach = Math.min(gridSize, Math.max(1, Math.ceil(radius / cellSize)));
  return {
    minX: Math.max(0, x - reach),
    maxX: Math.min(gridSize - 1, x + reach),
    minZ: Math.max(0, z - reach),
    maxZ: Math.min(gridSize - 1, z + reach),
  };
};
