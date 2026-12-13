import type { DirectoryFile } from '../../project/directory/contract';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import type { SpriteProduct } from '../sprite/contract';
import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_CATALOG_PATH,
  floraSourcePaths,
  FLORA_CELL_IDS,
  type FloraCellId,
} from '../../project/directory/worldFlora';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { readCanvasDims } from '../../project/sprite/readLayer';
import { prepareDirectorySprite, createSpriteLookupCache } from './sprite';

const projectCells = (files: ReadonlyMap<string, DirectoryFile>) => {
  const cells = new Map<FloraCellId, string>();
  const file = files.get(FLORA_CATALOG_PATH);
  if (!file) return cells;
  const catalog = parseSpriteSource(file.source, file.path);
  if (
    catalog.kind !== 'module' ||
    catalog.materials.length ||
    catalog.masks.length ||
    catalog.tiles ||
    catalog.designs ||
    catalog.rawDesigns ||
    catalog.outputs.length ||
    catalog.previews.length ||
    catalog.hookAliases ||
    catalog.designChecks
  )
    throw new Error(`${file.path} must be an import-only flora module`);
  for (const { alias, path } of catalog.imports) {
    const target = resolveImportPath(file.path, path);
    if (!target || !files.has(target))
      throw new Error(`Unresolved flora sprite ${path} in ${file.path}`);
    if (FLORA_CELL_IDS.includes(alias))
      throw new Error(`Duplicate flora cell ${alias} in ${file.path}`);
    cells.set(alias, target);
  }
  return cells;
};

export const resolveWorldFloraSprites = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  parsed = new Map<string, SpriteSourceUnit>(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const sources = floraSourcePaths(projectCells(filesByPath));
  assertFloraCapacity(sources.size);
  const pending = new Map<
    string,
    Extract<ReturnType<typeof prepareDirectorySprite>, { ok: true }>
  >();
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  const cache = createSpriteLookupCache();
  for (const spritePath of sources.values()) {
    if (pending.has(spritePath) || !filesByPath.has(spritePath)) continue;
    const prepared = prepareDirectorySprite(filesByPath, spritePath, parsed, cache);
    if (!prepared.ok)
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${prepared.result.diagnostics[0]?.actual}`,
      );
    assertFloraCanvas(spritePath, ...readCanvasDims(spritePath, prepared.canvas));
    pending.set(spritePath, prepared);
    paths.push(...prepared.paths);
  }
  const products = new Map<string, SpriteProduct>();
  for (const [spritePath, { compile }] of pending) {
    const result = compile();
    if (!result.ok)
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    products.set(spritePath, result.products[0]!);
  }
  for (const [id, path] of sources) {
    const product = products.get(path);
    if (product) floraSprites.set(id, product);
  }
  return { floraSprites, paths };
};
