import standard from '../../../../library/sdk/spec/worldFlora.json';
import { virtualLibraryLogicalPath } from '../stdlib/resolve';
import type { DirectoryFile } from './contract';

export const FLORA_CELL_PX = 64;
export const FLORA_ATLAS_PX = 512;
export const FLORA_CELL_GUTTER_PX = 8;
export const FLORA_CELL_STRIDE_PX = FLORA_CELL_PX + FLORA_CELL_GUTTER_PX * 2;
export const FLORA_ATLAS_COLS = Math.floor(FLORA_ATLAS_PX / FLORA_CELL_STRIDE_PX);

export const assertFloraCapacity = (count: number): void => {
  const capacity = FLORA_ATLAS_COLS ** 2;
  if (count > capacity) throw new Error(`Flora atlas supports at most ${capacity} cells`);
};

export const assertFloraCanvas = (id: string, width: number, height: number): void => {
  if (width !== FLORA_CELL_PX || height !== FLORA_CELL_PX) {
    throw new Error(
      `Flora sprite "${id}" must be ${FLORA_CELL_PX}x${FLORA_CELL_PX}, got ${width}x${height}`,
    );
  }
};

export type FloraCellId = string;
export const WORLD_FLORA_SOURCES = Object.freeze(standard.cells);
export const FLORA_CATALOG_PATH = 'assets/sprites/flora/catalog.ashfox';
export const FLORA_CELL_IDS = Object.freeze(WORLD_FLORA_SOURCES.map((cell) => cell.id));

/** Standard slots stay fixed. Project declarations append in native import order. */
export const floraCatalog = <T>(
  defaults: ReadonlyMap<FloraCellId, T>,
  project: ReadonlyMap<FloraCellId, T>,
): ReadonlyMap<FloraCellId, T> => new Map([...defaults, ...project]);

export const standardFloraFiles = (
  readSource: (path: string) => string,
): ReadonlyMap<string, DirectoryFile> => {
  const paths = [...standardPaths.values(), virtualLibraryLogicalPath(standard.materialModule)];
  return new Map(paths.map((path) => [path, { path, source: readSource(path) }]));
};

const standardPaths = new Map(WORLD_FLORA_SOURCES.map(({ id, path }) => [id, path]));
export const floraSourcePaths = (project: ReadonlyMap<FloraCellId, string>) =>
  floraCatalog(standardPaths, project);

export const floraRoots = Object.freeze([...standardPaths.values(), FLORA_CATALOG_PATH]);
