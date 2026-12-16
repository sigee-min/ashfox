import type { DirectoryFile } from '../../project/directory/contract';
import { parseSpriteSource } from '../../project/sprite/source';
import type { SpriteProduct } from '../sprite/contract';
import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_CATALOG_PATH,
  floraSourcePaths,
  standardFloraCellIds,
  standardFloraPathMap,
  type FloraCellId,
} from '../../project/directory/worldFlora';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { readCanvasDims } from '../../project/sprite/readLayer';
import { resolveWorkspaceSprite } from './spriteProducts';
import { createSpriteWorkspaceCache, type SpriteWorkspaceCache } from './cache';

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
    if (standardFloraCellIds().includes(alias))
      throw new Error(`Duplicate flora cell ${alias} in ${file.path}`);
    cells.set(alias, target);
  }
  return cells;
};

const floraSourceOf = (
  id: FloraCellId,
  spritePath: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  stdPaths: ReadonlyMap<FloraCellId, string>,
): readonly [string, string | undefined] | null => {
  if (filesByPath.has(spritePath)) return [spritePath, undefined];
  const stdPath = stdPaths.get(id);
  return stdPath && filesByPath.has(stdPath) ? [stdPath, id] : null;
};

const floraTargetKey = (path: string, tileId?: string) => (tileId ? `${path}#${tileId}` : path);

export const resolveWorldFloraSprites = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  cache: SpriteWorkspaceCache = createSpriteWorkspaceCache(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const sources = floraSourcePaths(projectCells(filesByPath));
  assertFloraCapacity(sources.size);
  const stdPaths = standardFloraPathMap();
  const pending = new Map<
    string,
    Extract<ReturnType<typeof resolveWorkspaceSprite>, { ok: true }>
  >();
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  for (const [id, spritePath] of sources) {
    const target = floraSourceOf(id, spritePath, filesByPath, stdPaths);
    if (!target) continue;
    const [path, tileId] = target;
    const key = floraTargetKey(path, tileId);
    if (pending.has(key)) continue;
    const prepared = resolveWorkspaceSprite(filesByPath, path, cache, tileId);
    if (!prepared.ok)
      throw new Error(
        `Failed to compile flora sprite ${path}: ${prepared.result.diagnostics[0]?.actual}`,
      );
    assertFloraCanvas(path, ...readCanvasDims(path, prepared.canvas));
    pending.set(key, prepared);
    paths.push(...prepared.paths);
  }
  for (const [id, spritePath] of sources) {
    const target = floraSourceOf(id, spritePath, filesByPath, stdPaths);
    if (!target) continue;
    const [path, tileId] = target;
    const result = pending.get(floraTargetKey(path, tileId))!.compile();
    if (!result.ok)
      throw new Error(
        `Failed to compile flora sprite ${path}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    floraSprites.set(id, result.products[0]!);
  }
  return { floraSprites, paths };
};
