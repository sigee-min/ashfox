import type { ResolvedCamera } from '../../../../../library/sdk/spec/camera';
import { createCameraResolver } from '../camera/resolve';
import { attachPreviewCameras, resolveCameraViews, type CameraViews } from '../camera/views';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { compareText } from '@ashfox/internal-contracts';
import type { SoundProduct } from '@ashfox/audio-core';
import { canonicalJsonString } from '../../canonicalJson';
import type { HooksDocument } from '../../hooks/contract';
import { sha256Digest } from '../../provenance/digest';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
  type RawDeclaredOutput,
} from '../../project/directory/declarations';
import type { RawDeclaredPreview } from '../../project/directory/previewDecl';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { SpriteSourceUnit } from '../../project/sprite/source';
import { inputFailure, sourceFailures, type SourceFailure } from '../../project/source/failure';
import { parseVfxSource } from '../../project/vfx/source';
import type { Sha256Digest, WorkspaceEntrySelector } from '../../project/workspace';
import type { CompiledVfx, VfxRecipe } from '../../vfx/contract';
import type { BedrockParticlePack } from '../../vfx/bedrock';
import type { VfxRuntimeSpec } from '../../vfx/specEmit';
import type { SpriteProduct } from '../sprite/contract';
import type { StructureAuditEvaluator, StructureProduct } from '../structure/contract';
import type { AshfoxSettingsOverride } from '../../settings';
import type { WorldProduct } from '../world';
import type { DirectoryWorkspaceCache } from './cache';
import type { DirectoryEntry } from './checks';
import type { ModelCompileProduct } from './models';
import { assertSoundWorkspaceBudget, resolveDirectoryHooks, type DirectoryFailure } from './hooks';
import { compilePreparedSound, prepareDirectorySound } from './sound';
import { compileDirectorySprite } from './sprite';
import { compileDirectoryStructure } from './structure';
import { compileDirectoryVfx } from './vfx';
import { prepareDirectoryWorld } from './world';

interface EntryProductBase {
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly declarations: AssetDeclarations;
  readonly hooks?: HooksDocument;
}

export type DirectoryProduct = EntryProductBase &
  (
    | { readonly kind: 'sprite'; readonly sprite: SpriteProduct }
    | ModelCompileProduct
    | { readonly kind: 'sound'; readonly sounds: readonly SoundProduct[] }
    | {
        readonly kind: 'structure';
        readonly structure: StructureProduct;
        readonly camera: ResolvedCamera;
        /** Compiled own `export design` variants keyed by stable design name (declaration order). */
        readonly variants: Readonly<Record<string, StructureProduct>>;
        /** Content identity of the structure's own source closure (entry, imports, hooks, custom models). */
        readonly closureHash: Sha256Digest;
      }
    | {
        readonly kind: 'vfx';
        readonly vfx: CompiledVfx;
        readonly recipe: VfxRecipe;
        readonly spec: VfxRuntimeSpec;
        readonly bedrock: BedrockParticlePack;
      }
    | {
        readonly kind: 'world';
        readonly world: WorldProduct;
      }
  );

export type DirectoryDiagnostic = SourceFailure;

export interface EntryOutput {
  readonly products: DirectoryProduct[];
  readonly nonModelPaths: Set<string>;
  readonly structureCustomPaths: Set<string>;
  readonly modelEntries: DirectoryEntry[];
}

type DomainEntryKind = 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';

type Files = ReadonlyMap<string, DirectoryFile>;
type PreparedSound = ReturnType<typeof prepareDirectorySound>;

interface DomainCompileContext {
  readonly packages: DirectoryWorkspace['packages'];
  readonly filesByPath: Files;
  readonly cache?: DirectoryWorkspaceCache;
  readonly evaluateStructureAudit: StructureAuditEvaluator;
  readonly preparedSounds: ReadonlyMap<string, PreparedSound>;
  readonly nonModelPaths: Set<string>;
  readonly settings?: AshfoxSettingsOverride;
}

type DomainCompiledOutcome =
  | { readonly ok: false; readonly diagnostics: readonly DirectoryDiagnostic[] }
  | {
      readonly ok: true;
      readonly id: string;
      readonly outputs: readonly RawDeclaredOutput[];
      readonly previews: readonly RawDeclaredPreview[];
      readonly resolveHooks?: boolean;
      readonly cameraViews?: CameraViews;
      readonly nonModelPaths: Iterable<string>;
      readonly structureCustomPaths?: Iterable<string>;
      readonly toProduct: (
        entry: WorkspaceEntrySelector,
        sourcePath: string,
        declarations: AssetDeclarations,
        hooks?: HooksDocument,
      ) => DirectoryProduct;
    };

interface DomainEntryCompiler {
  readonly kind: DomainEntryKind;
  readonly compile: (entry: DirectoryEntry, ctx: DomainCompileContext) => DomainCompiledOutcome;
}

export const resolveDomainKind = (topKind: string | undefined): DomainEntryKind | undefined => {
  if (topKind === 'sprite' || topKind === 'sound' || topKind === 'vfx' || topKind === 'world')
    return topKind;
  if (topKind === 'structure') return 'structure';
  return undefined;
};

const prepareSoundEntries = (
  entries: readonly DirectoryEntry[],
  kinds: ReadonlyMap<string, string | undefined>,
  filesByPath: Files,
): ReadonlyMap<string, PreparedSound> => {
  const prepared = new Map<string, PreparedSound>();
  const total = { outputFrames: 0, eventFrames: 0, weightedFrames: 0 };
  for (const e of entries) {
    if (kinds.get(e.path) !== 'sound') continue;
    const item = prepareDirectorySound(filesByPath, e.path);
    prepared.set(e.path, item);
    total.outputFrames += item.budget.outputFrames;
    total.eventFrames += item.budget.eventFrames;
    total.weightedFrames += item.budget.weightedFrames;
    assertSoundWorkspaceBudget(e.path, prepared.size, total);
  }
  return prepared;
};

export const createDomainCompileContext = (
  entries: readonly DirectoryEntry[],
  kinds: ReadonlyMap<string, string | undefined>,
  packages: DirectoryWorkspace['packages'],
  filesByPath: Files,
  evaluateStructureAudit: StructureAuditEvaluator,
  nonModelPaths: Set<string>,
  cache?: DirectoryWorkspaceCache,
  settings?: AshfoxSettingsOverride,
): DomainCompileContext => ({
  packages,
  filesByPath,
  cache,
  evaluateStructureAudit,
  preparedSounds: prepareSoundEntries(entries, kinds, filesByPath),
  nonModelPaths,
  settings,
});

const compileSpriteDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome => {
  const spriteUnits = ctx.cache?.spriteUnits ?? new Map<string, SpriteSourceUnit>();
  const compiled = compileDirectorySprite(ctx.filesByPath, entry.path, spriteUnits, ctx.cache);
  if (!compiled.result.ok) {
    return {
      ok: false,
      diagnostics: compiled.result.diagnostics.map(inputFailure),
    };
  }
  const sprite = compiled.result.products[0]!;
  const unit = spriteUnits.get(entry.path)!;
  return {
    ok: true,
    id: sprite.id,
    outputs: unit.outputs,
    previews: unit.previews,
    resolveHooks: true,
    nonModelPaths: compiled.paths,
    toProduct: (selector, sourcePath, declarations, hooks) => ({
      kind: 'sprite',
      entry: selector,
      sourcePath,
      sprite,
      declarations,
      ...(hooks ? { hooks } : {}),
    }),
  };
};

const compileSoundDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome => {
  const compiled = compilePreparedSound(ctx.preparedSounds.get(entry.path)!, entry.path);
  return {
    ok: true,
    id: compiled.unit.id,
    outputs: compiled.unit.outputs,
    previews: compiled.unit.previews,
    resolveHooks: true,
    nonModelPaths: compiled.soundPaths,
    toProduct: (selector, sourcePath, declarations, hooks) => ({
      kind: 'sound',
      entry: selector,
      sourcePath,
      sounds: compiled.sounds,
      declarations,
      ...(hooks ? { hooks } : {}),
    }),
  };
};

const structureClosureHash = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  paths: readonly string[],
): Sha256Digest => {
  const files = [...new Set([entryPath, ...paths])].sort(compareText).map((path) => {
    const file = filesByPath.get(path);
    if (!file) throw new Error(`Structure closure file is undeclared: ${path}`);
    return { path, source: file.source };
  });
  return sha256Digest(
    canonicalJsonString({ format: 'ashfox-structure-closure', files }),
  ) as Sha256Digest;
};

const compileStructureDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome => {
  const result = compileDirectoryStructure(
    ctx.filesByPath,
    entry.path,
    ctx.evaluateStructureAudit,
    ctx.cache,
  );
  const cameraPath = virtualLibraryLogicalPath(CAMERA_STD_MODULE);
  const cameraResolver = createCameraResolver(ctx.filesByPath.get(cameraPath)?.source);
  const cameraViews = resolveCameraViews(
    cameraResolver,
    'structure',
    0,
    result.rootUnit.previews,
    entry.path,
  );
  const closureHash = structureClosureHash(ctx.filesByPath, entry.path, [
    cameraPath,
    ...result.structurePaths,
    ...result.customPaths,
  ]);
  return {
    ok: true,
    id: result.structure.id,
    outputs: result.rootUnit.outputs,
    previews: result.rootUnit.previews,
    cameraViews,
    nonModelPaths: result.structurePaths,
    structureCustomPaths: result.customPaths,
    toProduct: (selector, sourcePath, declarations) => ({
      kind: 'structure',
      entry: selector,
      sourcePath,
      structure: result.structure,
      camera: cameraViews.camera,
      variants: result.variants,
      closureHash,
      declarations,
    }),
  };
};

const compileVfxDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome => {
  const unit = parseVfxSource(ctx.filesByPath.get(entry.path)!.source, entry.path);
  const bundle = compileDirectoryVfx(ctx.filesByPath, entry.path);
  return {
    ok: true,
    id: bundle.compiled.name,
    outputs: unit.outputs,
    previews: unit.previews,
    nonModelPaths: bundle.paths,
    toProduct: (selector, sourcePath, declarations) => ({
      kind: 'vfx',
      entry: selector,
      sourcePath,
      vfx: bundle.compiled,
      recipe: bundle.recipe,
      spec: bundle.spec,
      bedrock: bundle.bedrock,
      declarations,
    }),
  };
};

const compileWorldDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome => {
  const compiled = prepareDirectoryWorld(ctx.filesByPath, entry.path, ctx.packages, ctx.settings);
  return {
    ok: true,
    id: compiled.world.id,
    outputs: compiled.unit.outputs,
    previews: compiled.unit.previews,
    cameraViews: compiled.world.cameraViews,
    nonModelPaths: compiled.paths,
    toProduct: (selector, sourcePath, declarations) => ({
      kind: 'world',
      entry: selector,
      sourcePath,
      world: compiled.world,
      declarations,
    }),
  };
};

export const DOMAIN_ENTRY_COMPILERS: Readonly<Record<DomainEntryKind, DomainEntryCompiler>> =
  Object.freeze({
    sprite: { kind: 'sprite', compile: compileSpriteDomain },
    sound: { kind: 'sound', compile: compileSoundDomain },
    structure: { kind: 'structure', compile: compileStructureDomain },
    vfx: { kind: 'vfx', compile: compileVfxDomain },
    world: { kind: 'world', compile: compileWorldDomain },
  });

/** Template pipeline normalizing compilation, id/declaration checks, hooks, and outputs. */
export const runDomainEntry = (
  compiler: DomainEntryCompiler,
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
  output: EntryOutput,
): DirectoryFailure | null => {
  const outcome = compiler.compile(entry, ctx);
  if (!outcome.ok) return { ok: false, diagnostics: outcome.diagnostics };
  if (outcome.id !== entry.entry.entryName) {
    throw new Error(`Entry name must match ${compiler.kind} id: ${entry.path}`);
  }
  const declarations = validateAssetDeclarations(
    compiler.kind,
    outcome.outputs,
    outcome.previews,
    entry.path,
  );
  let hooks: HooksDocument | undefined;
  if (outcome.resolveHooks) {
    const resolvedHooks = resolveDirectoryHooks(entry.path, ctx.filesByPath, ctx.nonModelPaths);
    if (resolvedHooks.failure) return resolvedHooks.failure;
    hooks = resolvedHooks.hooks;
  }
  output.products.push(
    outcome.toProduct(
      entry.entry,
      entry.path,
      outcome.cameraViews ? attachPreviewCameras(declarations, outcome.cameraViews) : declarations,
      hooks,
    ),
  );
  for (const p of outcome.nonModelPaths) output.nonModelPaths.add(p);
  if (outcome.structureCustomPaths) {
    for (const p of outcome.structureCustomPaths) output.structureCustomPaths.add(p);
  }
  return null;
};

/** Normalizes domain and workspace compile exceptions into closed directory diagnostics. */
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
