import type { SoundSourceUnit } from '@ashfox/audio-core';
import type { VfxSourceUnit } from '../../project/vfx/contract';
import type { WorldSourceUnit } from '../../project/world';
import type { CompiledModel } from '../../model/compiled';
import type { TextureAsset } from '../../model/texture';
import type { NativeSourceMetadata } from '../../project/directory/source';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import type { SpriteSourceUnit } from '../../project/sprite/source';
import type { StructureSourceUnit } from '../../project/structure';
import type { EvaluatedStructureResult } from '../structure/contract';

export interface CachedCustomModel {
  readonly model: CompiledModel;
  readonly closurePaths: readonly string[];
}

export interface SpriteModuleLookup {
  readonly importTargets: ReadonlyMap<string, string>;
  readonly declIds: Readonly<Record<'masks' | 'materials', ReadonlySet<string>>>;
  readonly exported: Readonly<Record<'masks' | 'materials', readonly Record<string, unknown>[]>>;
}

export interface DirectoryWorkspaceCache {
  readonly topKinds: Map<string, string | undefined>;
  readonly inspected: Map<string, NativeSourceMetadata>;
  readonly soundUnits: Map<string, SoundSourceUnit>;
  readonly vfxUnits: Map<string, VfxSourceUnit>;
  readonly worldUnits: Map<string, WorldSourceUnit>;
  readonly structureUnits: Map<string, StructureSourceUnit>;
  readonly spriteUnits: Map<string, SpriteSourceUnit>;
  readonly assetUnits: Map<string, AssetSourceParseResult>;
  readonly customModels: Map<string, CachedCustomModel>;
  readonly evaluatedGrids: Map<string, EvaluatedStructureResult>;
  readonly tileTextures: Map<string, TextureAsset>;
  readonly spriteLookups: Map<string, SpriteModuleLookup>;
  readonly spriteSymbols: Map<string, string>;
}

/** Creates per-workspace caches shared across directory compilation stages. */
export const createDirectoryWorkspaceCache = (): DirectoryWorkspaceCache => ({
  topKinds: new Map(),
  inspected: new Map(),
  soundUnits: new Map(),
  vfxUnits: new Map(),
  worldUnits: new Map(),
  structureUnits: new Map(),
  spriteUnits: new Map(),
  assetUnits: new Map(),
  customModels: new Map(),
  evaluatedGrids: new Map(),
  tileTextures: new Map(),
  spriteLookups: new Map(),
  spriteSymbols: new Map(),
});

/** Only successful parses belong to the workspace. Resolution stays local to each entry. */
export const readUnit = <T extends object>(
  units: Map<string, T> | undefined,
  parse: (source: string, path: string) => T,
  source: string,
  path: string,
): T => {
  const cached = units?.get(path);
  if (cached) return cached;
  const unit = parse(source, path);
  units?.set(path, unit);
  return unit;
};
