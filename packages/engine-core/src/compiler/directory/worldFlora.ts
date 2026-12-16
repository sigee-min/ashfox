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

const activeFloraSources = (
  sources: ReadonlyMap<FloraCellId, string>,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): ReadonlyMap<FloraCellId, string> => {
  const stdPaths = standardFloraPathMap();
  const resolved = new Map<FloraCellId, string>();
  for (const [id, spritePath] of sources) {
    const active = filesByPath.has(spritePath) ? spritePath : stdPaths.get(id);
    if (active && filesByPath.has(active)) resolved.set(id, active);
  }
  return resolved;
};

export const resolveWorldFloraSprites = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  cache: SpriteWorkspaceCache = createSpriteWorkspaceCache(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const sources = floraSourcePaths(projectCells(filesByPath));
  assertFloraCapacity(sources.size);
  const resolved = activeFloraSources(sources, filesByPath);
  const pending = new Map<
    string,
    Extract<ReturnType<typeof resolveWorkspaceSprite>, { ok: true }>
  >();
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  for (const spritePath of resolved.values()) {
    if (pending.has(spritePath)) continue;
    const prepared = resolveWorkspaceSprite(filesByPath, spritePath, cache);
    if (!prepared.ok)
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${prepared.result.diagnostics[0]?.actual}`,
      );
    assertFloraCanvas(spritePath, ...readCanvasDims(spritePath, prepared.canvas));
    pending.set(spritePath, prepared);
    paths.push(...prepared.paths);
  }
  for (const [id, spritePath] of resolved) {
    const prepared = pending.get(spritePath);
    if (!prepared) continue;
    const result = prepared.compile();
    if (!result.ok)
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    floraSprites.set(id, result.products[0]!);
  }
  return { floraSprites, paths };
};
