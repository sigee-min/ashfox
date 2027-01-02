/**
 * A workspace as the world reader takes its modules: a pack module is read with the files it names,
 * and a structure and a model file use the same compiler as an entry of their own.
 *
 * This module reaches no world compiler, so that a domain without worlds reads an orphan pack
 * module without one in its build.
 */
import { hasHooksContent } from '../../hooks/resolve';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { sourceReader } from '../../project/stdlib/defaults';
import { joinPackagePath } from '../../project/directory/closure';
import type { DirectoryFile } from '../../project/directory/contract';
import { readDirectoryWorkspace } from '../../project/directory/read';
import { parseAssetSource } from '../../project/program/asset/parse';
import {
  parseFailureError,
  SourceFailureError,
  sourceLocation,
} from '../../project/source/failure';
import {
  readWorldPack,
  type WorldIntentDiagnostic,
  type WorldPackModules,
} from '../../project/world/intent';
import { resolveSettings, type AshfoxSettingsOverride } from '../../settings';
import type {
  RegionalStructure,
  StructureProduct,
  StructureAuditEvaluator,
} from '../structure/contract';
import type { RegionalPack } from '../world/regional';
import { createCameraLookup } from './cameraLookup';
import type { ModelCompileProduct } from './models';
import { createPropLoader, type PropModule } from './propModels';
import { compileDirectoryStructure } from './structure';
import {
  collectHookModuleClosure,
  createStructureCache,
  declaredFiles,
  readTopKind,
  readUnit,
  type FilesByPath,
  type PreparedAssetModules,
} from './units';

export interface WorkspaceModuleSource {
  readonly signal?: AbortSignal;
  readonly packModules?: WorldPackModules;
  /** Already solved within this immutable workspace and settings. */
  readonly preparedStructures?: (path: string) => CompiledObject | undefined;
  /** Keeps a compiled structure under everything its compile reads. */
  readonly solved?: (inputs: () => unknown, compile: () => CompiledObject) => CompiledObject;
  readonly configuration: string;
  readonly assetModules?: PreparedAssetModules;
  readonly files: readonly DirectoryFile[];
  readonly virtualLibraries?: ReadonlyMap<string, string>;
  readonly evaluateStructureAudit: StructureAuditEvaluator;
  readonly settings?: AshfoxSettingsOverride;
}

export type CompiledObject =
  | { readonly kind: 'model'; readonly product: ModelCompileProduct }
  | {
      readonly kind: 'structure';
      readonly product: RegionalStructure;
      readonly modelSources: Readonly<Record<string, string>>;
    };

export const reject = (file: string, diagnostics: readonly WorldIntentDiagnostic[]): never => {
  throw new SourceFailureError(
    diagnostics.map(({ code, message, hint, span, path }) => ({
      code,
      message,
      hint,
      file: path ?? file,
      location: sourceLocation(path ?? file, span),
    })),
  );
};

function visualHooks({ colliders: _physical, ...visual }: StructureProduct['hooks']) {
  return hasHooksContent(visual) ? visual : undefined;
}

function objectStore(build: (key: string) => CompiledObject) {
  // Pack facts and layout use grids only. Never pin baked geometry and all
  // texture planes for the lifetime of a world through the module cache.
  const compiled = new Map<string, CompiledObject>();
  const grids = new Map<string, RegionalStructure['grid']>();
  let recent: { key: string; object: CompiledObject } | undefined;
  /** `key` is a file, or `file#design` for a named design of a structure file. */
  const compile = (key: string): CompiledObject => {
    if (recent?.key === key) return recent.object;
    let object = compiled.get(key);
    if (object) return object;
    object = build(key);
    if (object.kind === 'structure') {
      recent = { key, object };
      grids.set(key, object.product.grid);
    } else compiled.set(key, object);
    return object;
  };
  const gridOf = (path: string) => {
    const grid = grids.get(path);
    if (grid) return grid;
    const object = compile(path);
    if (object.kind !== 'structure') throw new Error(`Not a structure: ${path}`);
    return object.product.grid;
  };
  return { compile, gridOf };
}

const compilerOf = (
  source: WorkspaceModuleSource,
  filesByPath: FilesByPath,
  config: ReturnType<typeof readDirectoryWorkspace>,
) => {
  const packages = filesByPath.packages!;
  const { blocks } = resolveSettings(config.settings, source.settings);
  const cache = createStructureCache(source.assetModules);
  const kindOf = (path: string) =>
    readTopKind(path, filesByPath.get(path)?.source ?? '', cache.topKinds);
  const modelFiles = new Map<string, { packageName: string; relativePath: string }>();
  for (const pkg of packages) {
    for (const declared of [...pkg.manifest.entries, ...pkg.manifest.modules]) {
      const path = joinPackagePath(pkg.root, declared.path);
      if (kindOf(path) !== 'model') continue;
      modelFiles.set(path, {
        packageName: pkg.name,
        relativePath: declared.path,
      });
    }
  }
  const moduleOf = (path: string): PropModule | undefined => {
    const item = modelFiles.get(path);
    if (!item) return undefined;
    const text = filesByPath.get(path)!.source;
    const parsed = readUnit(cache.assetUnits, parseAssetSource, text, path);
    if (!parsed.unit || parsed.diagnostics.length > 0)
      throw parseFailureError(path, parsed.diagnostics);
    return {
      entry: { packageName: item.packageName, entryName: parsed.unit.id },
      path,
      relativePath: item.relativePath,
    };
  };
  const resources = { cameraFor: createCameraLookup(), cache };
  const loadModel = createPropLoader({ ...config, packages }, filesByPath, moduleOf, resources);
  const loadImportedModel = (path: string) => loadModel(path)[0];
  const store = objectStore((key) => {
    const [path, design] = key.split('#') as [string, string?];
    const prepared = source.preparedStructures?.(key);
    if (prepared) return prepared;
    if (kindOf(path) === 'model') {
      const products = loadModel(path);
      if (products.length === 0) throw new Error(`Missing model source: ${path}`);
      return { kind: 'model', product: products[0]! };
    }
    const compile = (): CompiledObject => {
      const { structure, variants, modelSources } = compileDirectoryStructure(
        filesByPath,
        path,
        source.evaluateStructureAudit,
        packages,
        cache,
        path,
        blocks,
        source.signal,
        loadImportedModel,
      );
      const { id, grid, lighting, bakedMesh, blockSettings, surfaces, playableMeta, hooks, audit } =
        design === undefined ? structure : variants[design]!;
      const product = {
        id,
        grid,
        lighting,
        bakedMesh,
        blockSettings,
        surfaces,
        playableMeta,
        hooks: visualHooks(hooks),
        audit,
      };
      return { kind: 'structure', product, modelSources };
    };
    if (!source.solved) return compile();
    // The declarations, the block settings and every module the file reaches, each by its text.
    const inputs = () => [
      source.configuration,
      blocks,
      key,
      [...collectHookModuleClosure([path], filesByPath, packages)]
        .sort()
        .map((file) => [file, filesByPath.get(file)?.source ?? null]),
    ];
    return source.solved(inputs, compile);
  });
  return { packages, cache, ...store };
};

/** A pack module of a workspace and what compiles the files it names. */
export const openWorkspace = (source: WorkspaceModuleSource) => {
  const config = readDirectoryWorkspace(source.configuration);
  const filesByPath = declaredFiles(config, source.files, source.virtualLibraries);
  const read = sourceReader(filesByPath);
  const compiler = compilerOf(source, filesByPath, config);
  const modules: WorldPackModules = source.packModules ?? new Map();
  const loadPack = (text: string, path: string): RegionalPack => {
    const loaded = readWorldPack(text, path, {
      modules,
      read,
      solveStructure: compiler.gridOf,
      resolve: (owner, spec) => resolveWorkspaceImport(compiler.packages, owner, spec),
    });
    return loaded.pack ?? reject(path, loaded.diagnostics);
  };
  return { ...compiler, config, filesByPath, read, loadPack };
};

/** Reads one pack module on its own and fails with what the pack reader reports. */
export const readPackModule = (source: WorkspaceModuleSource, path: string): RegionalPack => {
  const { read, loadPack } = openWorkspace(source);
  return loadPack(read(path)!, path);
};
