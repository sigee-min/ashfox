import { DEFAULT_WORKSPACE_LIMITS, SOUND_WORK_LIMITS } from '../../project/workspace/limits';
import { AUDIO_POLICY } from '@ashfox/audio-core';
import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import type { HooksDocument } from '../../hooks/contract';
import { checkWorkspaceModularity } from '../../hooks/modularityGuard';
import { validateLayoutFiles } from '../../project/directory/canonicalLayout';
import { workspaceEntryDeclarations } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetDeclarations } from '../../project/directory/declarations';
import { supportsDeliveryFormat } from '../../project/directory/delivery';
import { validateLayoutGraph } from '../../project/directory/layoutGraph';
import { readDirectoryWorkspace } from '../../project/directory/read';
import {
  inspectNativeSource,
  type NativeSourceCache,
  type NativeSourceMetadata,
} from '../../project/directory/source';
import { SourceFailureError, sourceFailures } from '../../project/source/failure';
import type { WorldPackModules } from '../../project/world/intent';
import type { VfxTextureCache } from '../../project/vfx/texture';
import { SPRITE_POLICY } from '../../project/sprite/contract';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  type WorkspaceEntrySelector,
} from '../../project/workspace';
import { sha256Digest } from '../../provenance/digest';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettings,
  type AshfoxSettingsOverride,
} from '../../settings';
import type { SoundModuleCache } from './sound';
import type { SpriteBuild } from '../sprite/contract';

import { createCameraLookup, type ModelResources } from './cameraLookup';
import {
  createStructureCache,
  declaredFiles,
  entryKey,
  type DirectoryEntry,
  hookSourceFailure,
  readTopKind,
  readUnit,
  type DirectoryFailure,
  type FilesByPath,
  type StructureCache,
  type PreparedAssetModules,
} from './units';

export interface DirectoryWarning {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
}

export interface EntryProductBase {
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly declarations: AssetDeclarations;
  readonly hooks?: HooksDocument;
}

export type DirectoryCompilationOf<TProduct extends EntryProductBase> =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly sourceHash: string;
      readonly buildKey: string;
      readonly products: readonly TProduct[];
      readonly warnings?: readonly DirectoryWarning[];
    }
  | DirectoryFailure;

export interface SpriteModuleLookup {
  readonly importTargets: ReadonlyMap<string, string>;
  readonly declIds: Readonly<Record<'masks' | 'materials' | 'finishes', ReadonlySet<string>>>;
  readonly exported: Readonly<
    Record<'masks' | 'materials' | 'finishes', readonly Record<string, unknown>[]>
  >;
}

interface CachedSprite {
  readonly result: Extract<SpriteBuild, { ok: true }>;
  readonly paths: readonly string[];
}

export interface SpriteWorkspaceCache {
  readonly designOverride?: { path: string; fields: Readonly<Record<string, unknown>> };
  readonly spriteUnits: NativeSourceCache['spriteUnits'];
  readonly spriteLookups: Map<string, SpriteModuleLookup>;
  readonly spriteSymbols: Map<string, string>;
  readonly spriteProducts: Map<string, CachedSprite>;
}

export interface DirectoryWorkspaceCache
  extends NativeSourceCache, SpriteWorkspaceCache, StructureCache, SoundModuleCache {
  readonly textures: VfxTextureCache;
  readonly inspected: Map<string, NativeSourceMetadata>;
}

export interface DirectoryResources extends ModelResources {
  readonly cache?: DirectoryWorkspaceCache;
}

export const entryTopKind = (
  filePath: string,
  filesByPath: FilesByPath,
  cache?: Pick<DirectoryWorkspaceCache, 'topKinds'>,
): string | undefined => readTopKind(filePath, filesByPath.get(filePath)!.source, cache?.topKinds);

export const createSpriteWorkspaceCache = (): SpriteWorkspaceCache => ({
  spriteUnits: new Map(),
  spriteLookups: new Map(),
  spriteSymbols: new Map(),
  spriteProducts: new Map(),
});

export const createDirectoryWorkspaceCache = (
  modules?: PreparedAssetModules,
  designOverride?: SpriteWorkspaceCache['designOverride'],
): DirectoryWorkspaceCache => ({
  readUnit,
  readTopKind,
  inspected: new Map(),
  defaultBanks: new Map(),
  textures: new WeakMap(),
  soundUnits: new Map(),
  soundIndexes: new Map(),
  vfxUnits: new Map(),
  ...createSpriteWorkspaceCache(),
  designOverride,
  ...createStructureCache(modules),
});

// --- Entry keys, source budgets and declared workspace closure ---

export const sortDirectoryProducts = <
  T extends { readonly entry: { readonly packageName: string; readonly entryName: string } },
>(
  products: T[],
): T[] => products.sort((a, b) => compareText(entryKey(a.entry), entryKey(b.entry)));

// --- Budgets, exports, hooks and failure normalization ---

export class SoundWorkspaceBudget {
  private readonly total = {
    outputFrames: 0,
    eventFrames: 0,
    weightedFrames: 0,
  };

  charge(file: string, budget: typeof SOUND_WORK_LIMITS): void {
    for (const resource of ['outputFrames', 'eventFrames', 'weightedFrames'] as const) {
      const measured = (this.total[resource] += budget[resource]);
      const limit = SOUND_WORK_LIMITS[resource];
      if (measured > limit)
        throw new SourceFailureError([
          {
            code: 'sound.budget',
            file,
            message: `${file}: sound workspace budget exceeded: ${resource}=${measured}/${limit}`,
          },
        ]);
    }
  }
}

export const directoryCompilationExportsCheck = (
  config: DirectoryWorkspace,
  productsByEntry: ReadonlyMap<
    string,
    { readonly kind: 'sprite' | 'model' | 'sound' | 'structure' | 'vfx' | 'world' }
  >,
  soundsOf: (entry: WorkspaceEntrySelector) => readonly { readonly variant: string }[] | undefined,
): void => {
  for (const target of config.exports) {
    const p = productsByEntry.get(entryKey(target.entry));
    if (!p) throw new Error('Missing compiled product for export "' + target.name + '".');
    if (!supportsDeliveryFormat(p.kind, target.format)) {
      throw new Error('Export format does not match entry kind: ' + target.name);
    }
  }
  const exportsByName = new Map(config.exports.map((target) => [target.name, target]));
  for (const pack of config.packs ?? []) {
    if (pack.format !== 'minecraft_java') continue;
    for (const sound of pack.sounds) {
      const available = soundsOf(exportsByName.get(sound.source)!.entry);
      if (!available) throw new Error('Pack sound source kind mismatch: ' + sound.source);
      const set = new Set(available.map((s) => s.variant));
      if (sound.variants !== 'all' && sound.variants.some((v) => !set.has(v.id))) {
        throw new Error('Unknown sound variant in pack: ' + pack.name + '/' + sound.id);
      }
    }
  }
};

export const compileFailure = (error: unknown): DirectoryFailure => {
  const carried = sourceFailures(error);
  if (carried) return { ok: false, diagnostics: carried };
  const hint =
    error instanceof Error && 'hint' in error && typeof error.hint === 'string'
      ? error.hint
      : undefined;
  return {
    ok: false,
    diagnostics: [
      {
        code: 'workspace.compile',
        file: '.ashfoxworkspace',
        message: error instanceof Error ? error.message : String(error),
        ...(hint !== undefined ? { hint } : {}),
      },
    ],
  };
};

const projectBuildSettings = (
  settings: AshfoxSettings,
  hasWorld: boolean,
  hasStructure: boolean,
): unknown => {
  const diff = <K extends 'blocks' | 'water'>(k: K) =>
    canonicalJsonString(settings[k]) !== canonicalJsonString(DEFAULT_ASHFOX_SETTINGS[k])
      ? settings[k]
      : undefined;
  const blocks = hasWorld || hasStructure ? diff('blocks') : undefined;
  const water = hasWorld ? diff('water') : undefined;
  if (!hasWorld) return blocks && { blocks };
  return blocks || water
    ? { ...(blocks && { blocks }), ...(water && { water }), world: settings.world }
    : settings.world;
};

/** The one source-hash and build-key authority for directory workspaces. */
export const computeDirectoryBuildIdentity = (
  config: DirectoryWorkspace,
  effectiveFiles: readonly DirectoryFile[],
  settings?: AshfoxSettings,
  hasWorld = false,
  hasStructure = false,
): { readonly sourceHash: string; readonly buildKey: string } => {
  const sourceHash = sha256Digest(
    canonicalJsonString({
      config,
      files: [...effectiveFiles].sort((a, b) => compareText(a.path, b.path)),
    }),
  );
  const projected = settings && projectBuildSettings(settings, hasWorld, hasStructure);
  const buildKey = sha256Digest(
    sourceHash +
      SPRITE_POLICY +
      AUDIO_POLICY +
      ASHFOX_WORKSPACE_COMPILER_FINGERPRINT +
      ':directory-v2' +
      (projected ? canonicalJsonString(projected) : ''),
  );
  return { sourceHash, buildKey };
};

/** The one modularity verdict of a source set: its errors in guard order, or null. */
export const modularityFailure = (
  ...input: Parameters<typeof checkWorkspaceModularity>
): DirectoryFailure | null => {
  const diagnostics = checkWorkspaceModularity(...input)
    .diagnostics.filter((d) => d.severity === 'error')
    .slice(0, DEFAULT_WORKSPACE_LIMITS.maxDiagnostics)
    .map(hookSourceFailure);
  return diagnostics.length ? { ok: false, diagnostics } : null;
};

export const prepareWorkspaceInputs = (
  configuration: string,
  files: readonly DirectoryFile[],
  cache: DirectoryWorkspaceCache | undefined,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
) => {
  const raw = readDirectoryWorkspace(configuration);
  const effectiveSettings = resolveSettings(raw.settings, settings);
  const filesByPath = declaredFiles(raw, files, virtualLibraries);
  const config = { ...raw, packages: filesByPath.packages! };
  const effectiveFiles = [...filesByPath.values()];
  const entries: readonly DirectoryEntry[] = workspaceEntryDeclarations(config);
  if (!entries.length) throw new Error('Workspace must declare an entry');
  const packModules: WorldPackModules = new Map();
  if (config.name !== 'standalone') {
    const inspected = new Map<string, NativeSourceMetadata>();
    const fileViolation = validateLayoutFiles(filesByPath, (file, path) => {
      const meta = readUnit(
        cache?.inspected,
        (source, file) => inspectNativeSource(source, file, cache, packModules),
        file.source,
        path,
      );
      inspected.set(path, meta);
      return meta;
    });
    const violation =
      fileViolation ??
      validateLayoutGraph(
        inspected,
        entries.map((e) => e.path),
        config.packages,
      );
    if (violation) throw new Error(`${violation.path}: ${violation.code}: ${violation.message}`);
  }
  return {
    failure: modularityFailure(effectiveFiles),
    authored: raw,
    config,
    effectiveSettings,
    effectiveFiles,
    filesByPath,
    entries,
    cache,
    packModules,
    cameraFor: createCameraLookup(),
    virtualLibraries,
  };
};
