import type { ResolvedCamera } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { cameraPath, previewCamera, type DirectoryResources } from './resources';
import { attachPreviewCameras, resolveCameraViews, type CameraViews } from '../camera/views';
import { resolveLook, createPresetLookResolver } from '../look/resolve';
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
import { inputFailures, sourceFailures, type SourceFailure } from '../../project/source/failure';
import type { Sha256Digest, WorkspaceEntrySelector } from '../../project/workspace';
import type { CompiledVfx, VfxRecipe } from '../../vfx/contract';
import type { BedrockParticlePack } from '../../vfx/bedrock';
import type { VfxRuntimeSpec } from '../../vfx/specEmit';
import type { SpriteProduct } from '../sprite/contract';
import type { StructureAuditEvaluator, StructureProduct } from '../structure/contract';
import type { AshfoxSettingsOverride } from '../../settings';
import { compileWorkspaceSprite } from './spriteProducts';
import { createSpriteWorkspaceCache, type DirectoryWorkspaceCache } from './cache';
import type { DirectoryEntry } from './checks';
import type { ModelCompileProduct } from './models';
import { assertSoundWorkspaceBudget, resolveDirectoryHooks, type DirectoryFailure } from './hooks';
import { compilePreparedSound, prepareSoundGraph } from './sound';
import { assetProfileId } from '../assets/assetProfile';
import { compileDirectoryStructure } from './structure';
import { compileDirectoryVfx } from './vfx';

export interface EntryProductBase {
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly declarations: AssetDeclarations;
  readonly hooks?: HooksDocument;
}

export type NonWorldDirectoryProduct = EntryProductBase &
  (
    | { readonly kind: 'sprite'; readonly sprite: SpriteProduct }
    | ModelCompileProduct
    | { readonly kind: 'sound'; readonly sounds: readonly SoundProduct[] }
    | {
        readonly kind: 'structure';
        readonly structure: StructureProduct;
        readonly assetProfile: StructureProduct['assetProfile'];
        readonly camera: ResolvedCamera;
        readonly look: ResolvedLook;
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
  );

export type DirectoryDiagnostic = SourceFailure;

export interface EntryOutput<TProduct extends EntryProductBase = NonWorldDirectoryProduct> {
  readonly products: TProduct[];
  readonly nonModelPaths: Set<string>;
  readonly structureCustomPaths: Set<string>;
  readonly modelEntries: DirectoryEntry[];
}

export type NonWorldDomainKind = 'sprite' | 'sound' | 'structure' | 'vfx';
export type DomainEntryKind = NonWorldDomainKind | 'world';

type Files = ReadonlyMap<string, DirectoryFile>;
type PreparedSound = Parameters<typeof compilePreparedSound>[0];

export interface DomainCompileContext extends DirectoryResources {
  readonly packages: DirectoryWorkspace['packages'];
  readonly filesByPath: Files;
  readonly evaluateStructureAudit: StructureAuditEvaluator;
  readonly preparedSounds: ReadonlyMap<string, PreparedSound>;
  readonly nonModelPaths: Set<string>;
  readonly settings?: AshfoxSettingsOverride;
}

export type DomainCompiledOutcome<TProduct extends EntryProductBase = NonWorldDirectoryProduct> =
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
      ) => TProduct;
    };

export interface DomainEntryCompiler<
  TKind extends DomainEntryKind = NonWorldDomainKind,
  TProduct extends EntryProductBase = NonWorldDirectoryProduct,
> {
  readonly kind: TKind;
  readonly compile: (
    entry: DirectoryEntry,
    ctx: DomainCompileContext,
  ) => DomainCompiledOutcome<TProduct>;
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
  cache?: DirectoryWorkspaceCache,
): ReadonlyMap<string, PreparedSound> => {
  const prepared = new Map<string, PreparedSound>();
  const total = { outputFrames: 0, eventFrames: 0, weightedFrames: 0 };
  for (const e of entries) {
    if (kinds.get(e.path) !== 'sound') continue;
    const { unit, recipe, soundPaths } = prepareSoundGraph(cache?.soundUnits, filesByPath, e.path);
    prepared.set(e.path, { unit, recipe, soundPaths });
    total.outputFrames += recipe.budget.outputFrames;
    total.eventFrames += recipe.budget.eventFrames;
    total.weightedFrames += recipe.budget.weightedFrames;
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
  { cache, cameraFor }: DirectoryResources,
  settings?: AshfoxSettingsOverride,
): DomainCompileContext => ({
  packages,
  filesByPath,
  cache,
  cameraFor,
  evaluateStructureAudit,
  preparedSounds: prepareSoundEntries(entries, kinds, filesByPath, cache),
  nonModelPaths,
  settings,
});

const compileSpriteDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome => {
  const cache = ctx.cache ?? createSpriteWorkspaceCache();
  const { result, paths } = compileWorkspaceSprite(ctx.filesByPath, entry.path, cache);
  if (!result.ok) {
    return {
      ok: false,
      diagnostics: result.diagnostics.flatMap(inputFailures),
    };
  }
  const sprite = result.products[0]!;
  const unit = cache.spriteUnits.get(entry.path)!;
  return {
    ok: true,
    id: sprite.id,
    outputs: unit.outputs,
    previews: unit.previews,
    resolveHooks: true,
    nonModelPaths: paths,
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
    ctx.packages,
    ctx.cache,
    assetProfileId(entry.entry),
  );
  const { look, paths: lookPaths } = resolveLook(
    result.rootUnit.look!,
    entry.path,
    (path) => ctx.filesByPath.get(path)?.source,
  );
  const cameraResolver = previewCamera(ctx, ctx, entry.path, result.rootUnit);
  const cameraViews = resolveCameraViews(
    cameraResolver,
    'structure',
    look,
    result.rootUnit.previews,
    entry.path,
  );
  const closureHash = structureClosureHash(ctx.filesByPath, entry.path, [
    cameraPath(ctx.filesByPath),
    ...lookPaths,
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
      assetProfile: result.structure.assetProfile,
      camera: cameraViews.camera,
      look,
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
  const bundle = compileDirectoryVfx(ctx.filesByPath, entry.path, ctx.cache?.vfxUnits);
  const { unit } = bundle;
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

export const NON_WORLD_ENTRY_COMPILERS: Readonly<
  Record<NonWorldDomainKind, DomainEntryCompiler<NonWorldDomainKind, NonWorldDirectoryProduct>>
> = Object.freeze({
  sprite: { kind: 'sprite', compile: compileSpriteDomain },
  sound: { kind: 'sound', compile: compileSoundDomain },
  structure: { kind: 'structure', compile: compileStructureDomain },
  vfx: { kind: 'vfx', compile: compileVfxDomain },
});

/** Template pipeline normalizing compilation, id/declaration checks, hooks, and outputs. */
export const runDomainEntry = <TKind extends DomainEntryKind, TProduct extends EntryProductBase>(
  compiler: DomainEntryCompiler<TKind, TProduct>,
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
  output: EntryOutput<TProduct>,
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
    createPresetLookResolver(entry.path, (path) => ctx.filesByPath.get(path)?.source),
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
