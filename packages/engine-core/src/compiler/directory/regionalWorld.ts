/**
 * One world entry of a workspace as the regional planner takes it: the world is read with the
 * intent grammar, every pack it reaches is loaded, and the files its packs name are compiled when
 * first asked for.
 *
 * Guarantees: the revision is known before anything is laid out; a structure and a model file are
 * compiled once and by the same compile as an entry of their own.
 */
import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import { withStandardAssets } from '../../project/directory/slice';
import { joinPackagePath, resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile } from '../../project/directory/contract';
import { readDirectoryWorkspace } from '../../project/directory/read';
import { parseAssetSource } from '../../project/program/asset/parse';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import { createRecordScope } from '../../project/stdlib/records';
import { isStdLibraryLogicalPath } from '../../project/stdlib/resolve';
import {
  parseWorldIntent,
  readWorldPack,
  resolveWorldIntent,
  type WorldIntentDiagnostic,
} from '../../project/world/intent';
import { sha256Digest } from '../../provenance/digest';
import { resolveSettings, type AshfoxSettingsOverride } from '../../settings';
import type { StructureAuditEvaluator } from '../structure/contract';
import {
  collectWorldDependencies,
  planRegionalWorld,
  type ObjectSource,
  type RegionalError,
  type RegionalInput,
  type RegionalPack,
} from '../world/regional';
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
} from './units';

export interface RegionalWorldSource {
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly virtualLibraries: ReadonlyMap<string, string>;
  /** Logical path of the world file. */
  readonly entryPath: string;
  readonly evaluateStructureAudit: StructureAuditEvaluator;
  readonly settings?: AshfoxSettingsOverride;
}

export type CompiledObject =
  | { readonly kind: 'model'; readonly product: ModelCompileProduct }
  | {
      readonly kind: 'structure';
      readonly product: ReturnType<typeof compileDirectoryStructure>['structure'];
    };

const reject = (file: string, diagnostics: readonly WorldIntentDiagnostic[]): never => {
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

/** The modules whose exports a pack names beyond its own. */
const namedBy = ({ module, content }: RegionalPack): readonly string[] => [
  ...module.exports.flatMap(({ ref }) => {
    const [alias, name] = ref?.split('.') ?? [];
    const path = name === undefined ? undefined : module.imports?.[alias!];
    return path === undefined ? [] : [path];
  }),
  ...Object.values(content).flatMap((entry) => {
    if (entry.kind === 'terrain') return Object.values(entry.ground).map(({ path }) => path);
    return entry.kind === 'surface' && entry.decoration ? [entry.decoration.use.path] : [];
  }),
];

/** The modules whose records the surfaces and sounds of the packs name. */
const recordModulesOf = (packs: readonly RegionalPack[]): readonly string[] =>
  packs.flatMap(({ content }) =>
    Object.values(content).flatMap((entry) => {
      if (entry.kind === 'surface') return entry.layers.map((layer) => layer.block.path);
      return entry.kind === 'audio' ? entry.rules.map((rule) => rule.preset.path) : [];
    }),
  );

const compilerOf = (source: Omit<RegionalWorldSource, 'entryPath'>, filesByPath: FilesByPath) => {
  const config = readDirectoryWorkspace(source.configuration);
  const packages = withStandardAssets(config.packages, filesByPath.keys());
  const { blocks } = resolveSettings(config.settings, source.settings);
  const cache = createStructureCache();
  const kindOf = (path: string) =>
    readTopKind(path, filesByPath.get(path)?.source ?? '', cache.topKinds);
  const modules = new Map<string, PropModule>();
  for (const pkg of config.packages) {
    for (const declared of [...pkg.manifest.entries, ...pkg.manifest.modules]) {
      const path = joinPackagePath(pkg.root, declared.path);
      if (kindOf(path) !== 'model') continue;
      const text = filesByPath.get(path)!.source;
      const entryName = readUnit(cache.assetUnits, parseAssetSource, text, path).unit!.id;
      const entry = { packageName: pkg.name, entryName };
      modules.set(path, { entry, path, relativePath: declared.path });
    }
  }
  const { virtualLibraries } = source;
  const resources = { cameraFor: createCameraLookup(), cache, virtualLibraries };
  const loadModel = createPropLoader(config, filesByPath, modules, resources);
  const compiled = new Map<string, CompiledObject>();
  const compile = (path: string): CompiledObject => {
    let object = compiled.get(path);
    if (object) return object;
    if (kindOf(path) === 'model') {
      const products = loadModel(path);
      if (products.length === 0) throw new Error(`Missing model source: ${path}`);
      object = { kind: 'model', product: products[0]! };
    } else {
      const { structure } = compileDirectoryStructure(
        filesByPath,
        path,
        source.evaluateStructureAudit,
        config.packages,
        cache,
        path,
        blocks,
      );
      object = { kind: 'structure', product: structure };
    }
    compiled.set(path, object);
    return object;
  };
  return { packages, cache, compile };
};

/** A pack module of a workspace and what compiles the files it names. */
const openWorkspace = (source: Omit<RegionalWorldSource, 'entryPath'>) => {
  const config = readDirectoryWorkspace(source.configuration);
  const filesByPath = declaredFiles(config, source.files, source.virtualLibraries);
  const read = (path: string) => filesByPath.get(path)?.source;
  const compiler = compilerOf(source, filesByPath);
  const gridOf = (path: string) => {
    const object = compiler.compile(path);
    if (object.kind !== 'structure') throw new Error(`Not a structure: ${path}`);
    return object.product.grid;
  };
  const loadPack = (text: string, path: string): RegionalPack => {
    const loaded = readWorldPack(text, path, { read, solveStructure: gridOf });
    return loaded.pack ?? reject(path, loaded.diagnostics);
  };
  return { ...compiler, config, filesByPath, read, gridOf, loadPack };
};

/** Reads one pack module on its own and fails with what the pack reader reports. */
export const readPackModule = (
  source: Omit<RegionalWorldSource, 'entryPath'>,
  path: string,
): RegionalPack => {
  const { read, loadPack } = openWorkspace(source);
  return loadPack(read(path)!, path);
};

export const readRegionalWorld = (source: RegionalWorldSource) => {
  const { entryPath } = source;
  const { config, filesByPath, read, gridOf, loadPack, packages, cache, compile } =
    openWorkspace(source);
  const world = read(entryPath);
  if (world === undefined) throw new Error(`Missing world source: ${entryPath}`);
  const parsed = parseWorldIntent(world, entryPath);
  if (!parsed.draft || parsed.diagnostics.length) reject(entryPath, parsed.diagnostics);
  const draft = parsed.draft!;
  const packs = new Map<string, RegionalPack>();
  const queue = draft.imports.flatMap(
    ({ path }) => resolveWorkspaceImport(packages, entryPath, path, true) ?? [],
  );
  // The queue grows while it is walked.
  for (const path of queue) {
    const text = read(path);
    if (packs.has(path) || text === undefined) continue;
    const pack = loadPack(text, path);
    packs.set(path, pack);
    queue.push(...namedBy(pack));
  }
  const loaded = [...packs.values()];
  const resolved = resolveWorldIntent(
    draft,
    loaded.map((pack) => pack.module),
  );
  const intent = resolved.intent ?? reject(entryPath, resolved.diagnostics);
  const dependencies = collectWorldDependencies({
    intent,
    packs: loaded,
    packages,
    readSource: read,
  });
  const settings = resolveSettings(config.settings, source.settings);
  const input: RegionalInput = {
    water: settings.water,
    floraDensity: settings.world.floraDensity,
    blocks: settings.blocks,
    intent,
    packs: loaded,
    objectOf: (path): ObjectSource => {
      const object = compile(path);
      return object.kind === 'model' ? object.product.model : object.product.grid;
    },
  };
  /** Fails the build at the place in the world source that an error of the plan names. */
  const refuse = ({ code, message, span }: RegionalError): never => {
    const location = sourceLocation(entryPath, span);
    throw new SourceFailureError([{ code, message, file: entryPath, location }]);
  };
  const layOut = () => {
    const result = planRegionalWorld(input);
    return result.ok ? result.plan : refuse(result.error);
  };
  const records = () => {
    const named = collectHookModuleClosure(recordModulesOf(loaded), filesByPath, packages);
    const std = [...filesByPath.keys()].filter(isStdLibraryLogicalPath);
    return createRecordScope(new Set([...std, ...named]), read, undefined, cache.recordModules);
  };
  // The revision leaves out previews and the std modules; a kept result must see both.
  const whole = [...filesByPath.keys()].filter(
    (path) => path === entryPath || isStdLibraryLogicalPath(path),
  );
  const inputDigest = sha256Digest(
    canonicalJsonString([
      dependencies.digest,
      settings,
      whole.sort(compareText).map((path) => [path, sha256Digest(read(path)!)]),
    ]),
  );
  const laid = { layOut, records, refuse };
  return { intent, input, dependencies, inputDigest, read, gridOf, compile, ...laid };
};
