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

interface ActiveFloraSource {
  readonly path: string;
  readonly tileId?: string;
}

const activeFloraSources = (
  sources: ReadonlyMap<FloraCellId, string>,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): ReadonlyMap<FloraCellId, ActiveFloraSource> => {
  const stdPaths = standardFloraPathMap();
  const resolved = new Map<FloraCellId, ActiveFloraSource>();
  for (const [id, spritePath] of sources) {
    if (filesByPath.has(spritePath)) {
      resolved.set(id, { path: spritePath });
      continue;
    }
    const stdPath = stdPaths.get(id);
    if (stdPath && filesByPath.has(stdPath)) resolved.set(id, { path: stdPath, tileId: id });
  }
  return resolved;
};

const floraSourceKey = ({ path, tileId }: ActiveFloraSource): string =>
  tileId === undefined ? path : `${path}#${tileId}`;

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
  for (const target of resolved.values()) {
    const key = floraSourceKey(target);
    if (pending.has(key)) continue;
    const prepared = resolveWorkspaceSprite(filesByPath, target.path, cache, target.tileId);
    if (!prepared.ok)
      throw new Error(
        `Failed to compile flora sprite ${target.path}: ${prepared.result.diagnostics[0]?.actual}`,
      );
    assertFloraCanvas(target.path, ...readCanvasDims(target.path, prepared.canvas));
    pending.set(key, prepared);
    paths.push(...prepared.paths);
  }
  for (const [id, target] of resolved) {
    const prepared = pending.get(floraSourceKey(target));
    if (!prepared) continue;
    const result = prepared.compile();
    if (!result.ok)
      throw new Error(
        `Failed to compile flora sprite ${target.path}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    floraSprites.set(id, result.products[0]!);
  }
  return { floraSprites, paths };
};
