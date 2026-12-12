import type { DirectoryFile } from '../../project/directory/contract';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import type { SpriteProduct } from '../sprite/contract';
import {
  FLORA_CATALOG_PATH,
  floraSourcePaths,
  FLORA_CELL_IDS,
  type FloraCellId,
} from '../../project/directory/worldFlora';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { compileDirectorySprite, createSpriteLookupCache } from './sprite';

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
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  const cache = createSpriteLookupCache();
  for (const [id, spritePath] of floraSourcePaths(projectCells(filesByPath))) {
    if (!filesByPath.has(spritePath)) continue;
    const compiled = compileDirectorySprite(filesByPath, spritePath, parsed, cache);
    if (!compiled.result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${compiled.result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    floraSprites.set(id, compiled.result.products[0]!);
    paths.push(...compiled.paths);
  }
  return { floraSprites, paths };
};
