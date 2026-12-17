import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_CATALOG_PATH,
  floraSourcePaths,
  standardFloraCellIds,
  standardFloraPathMap,
  type FloraCellId,
} from '../../project/directory/worldFlora';
import { readCanvasDims } from '../../project/sprite/readLayer';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { parseSpriteSource } from '../../project/sprite/source';
import type { SpriteProduct } from '../sprite/contract';
import {
  createSpriteWorkspaceCache,
  type FilesByPath,
  type SpriteWorkspaceCache,
} from './workspace';

import { resolveWorkspaceSprite } from './sprite';

const projectFloraCells = (files: FilesByPath) => {
  const cells = new Map<FloraCellId, string>();
  const file = files.get(FLORA_CATALOG_PATH);
  if (!file) return cells;
  const catalog = parseSpriteSource(file.source, file.path);
  const invalid =
    catalog.kind !== 'module' ||
    catalog.materials.length > 0 ||
    catalog.masks.length > 0 ||
    Boolean(
      catalog.tiles ||
      catalog.designs ||
      catalog.rawDesigns ||
      catalog.hookAliases ||
      catalog.designChecks,
    ) ||
    catalog.outputs.length > 0 ||
    catalog.previews.length > 0;
  if (invalid) throw new Error(`${file.path} must be an import-only flora module`);
  for (const { alias, path } of catalog.imports) {
    const target = resolveImportPath(file.path, path);
    if (!target || !files.has(target)) {
      throw new Error(`Unresolved flora sprite ${path} in ${file.path}`);
    }
    if (standardFloraCellIds().includes(alias)) {
      throw new Error(`Duplicate flora cell ${alias} in ${file.path}`);
    }
    cells.set(alias, target);
  }
  return cells;
};

const floraSourceOf = (
  id: FloraCellId,
  spritePath: string,
  filesByPath: FilesByPath,
  stdPaths: ReadonlyMap<FloraCellId, string>,
): readonly [string, string | undefined] | null => {
  if (filesByPath.has(spritePath)) return [spritePath, undefined];
  const stdPath = stdPaths.get(id);
  return stdPath && filesByPath.has(stdPath) ? [stdPath, id] : null;
};

const prepareFloraBatch = (
  sources: ReadonlyMap<FloraCellId, string>,
  filesByPath: FilesByPath,
  stdPaths: ReadonlyMap<FloraCellId, string>,
  cache: SpriteWorkspaceCache,
  paths: string[],
) => {
  const pending = new Map<
    string,
    Extract<ReturnType<typeof resolveWorkspaceSprite>, { ok: true }>
  >();
  for (const [id, spritePath] of sources) {
    const target = floraSourceOf(id, spritePath, filesByPath, stdPaths);
    if (!target) continue;
    const [path, tileId] = target;
    const key = tileId ? `${path}#${tileId}` : path;
    if (pending.has(key)) continue;
    const prepared = resolveWorkspaceSprite(filesByPath, path, cache, tileId);
    if (!prepared.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}: ${prepared.result.diagnostics[0]?.actual}`,
      );
    }
    assertFloraCanvas(path, ...readCanvasDims(path, prepared.canvas));
    pending.set(key, prepared);
    paths.push(...prepared.paths);
  }
  return pending;
};

export const resolveWorldFloraSprites = (
  filesByPath: FilesByPath,
  cache: SpriteWorkspaceCache = createSpriteWorkspaceCache(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const sources = floraSourcePaths(projectFloraCells(filesByPath));
  assertFloraCapacity(sources.size);
  const stdPaths = standardFloraPathMap();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  const pending = prepareFloraBatch(sources, filesByPath, stdPaths, cache, paths);
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  for (const [id, spritePath] of sources) {
    const target = floraSourceOf(id, spritePath, filesByPath, stdPaths);
    if (!target) continue;
    const [path, tileId] = target;
    const result = pending.get(tileId ? `${path}#${tileId}` : path)!.compile();
    if (!result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    floraSprites.set(id, result.products[0]!);
  }
  return { floraSprites, paths };
};
