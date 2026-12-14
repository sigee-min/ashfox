import type { SpriteBuild } from '../sprite/contract';
import { createPropMeasure } from '../assets/assetProfile';
import type { RecordModuleCache } from '../../project/stdlib/records';
import type { CompiledModel } from '../../model/compiled';
import type { TextureAsset } from '../../model/texture';
import type { NativeSourceCache, NativeSourceMetadata } from '../../project/directory/source';
import type { EvaluatedStructureResult } from '../structure/contract';

export interface CachedCustomModel {
  readonly profile: import('../assets/contract').AssetProfile;
  readonly model: CompiledModel;
  readonly closurePaths: readonly string[];
}

export interface SpriteModuleLookup {
  readonly importTargets: ReadonlyMap<string, string>;
  readonly declIds: Readonly<Record<'masks' | 'materials', ReadonlySet<string>>>;
  readonly exported: Readonly<Record<'masks' | 'materials', readonly Record<string, unknown>[]>>;
}

interface CachedSprite {
  readonly result: Extract<SpriteBuild, { ok: true }>;
  readonly paths: readonly string[];
  readonly canvas: unknown;
}

export interface SpriteWorkspaceCache {
  readonly spriteUnits: NativeSourceCache['spriteUnits'];
  readonly spriteLookups: Map<string, SpriteModuleLookup>;
  readonly spriteSymbols: Map<string, string>;
  readonly spriteProducts: Map<string, CachedSprite>;
}

export const createSpriteWorkspaceCache = (): SpriteWorkspaceCache => ({
  spriteUnits: new Map(),
  spriteLookups: new Map(),
  spriteSymbols: new Map(),
  spriteProducts: new Map(),
});

export interface DirectoryWorkspaceCache extends NativeSourceCache, SpriteWorkspaceCache {
  readonly recordModules: RecordModuleCache;
  readonly inspected: Map<string, NativeSourceMetadata>;
  readonly measureProp: ReturnType<typeof createPropMeasure>;
  readonly customModels: Map<string, CachedCustomModel>;
  readonly evaluatedGrids: Map<string, EvaluatedStructureResult>;
  readonly tileTextures: Map<string, TextureAsset>;
}

/** Creates per-workspace caches shared across directory compilation stages. */
export const createDirectoryWorkspaceCache = (): DirectoryWorkspaceCache => ({
  readUnit,
  recordModules: new Map(),
  topKinds: new Map(),
  inspected: new Map(),
  soundUnits: new Map(),
  vfxUnits: new Map(),
  worldUnits: new Map(),
  structureUnits: new Map(),
  ...createSpriteWorkspaceCache(),
  assetUnits: new Map(),
  measureProp: createPropMeasure(),
  customModels: new Map(),
  evaluatedGrids: new Map(),
  tileTextures: new Map(),
});

/** Only successful parses belong to the workspace. */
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
