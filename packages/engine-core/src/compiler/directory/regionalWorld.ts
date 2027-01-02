/**
 * One world entry of a workspace as the regional planner takes it: the world is read with the
 * intent grammar, every pack it reaches is loaded, and the files its packs name are compiled when
 * first asked for.
 *
 * Guarantees: the revision is known before anything is laid out.
 */
import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { createRecordScope } from '../../project/stdlib/records';
import { defaultPaths } from '../../project/stdlib/defaults';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import { parseWorldIntent, resolveWorldIntent } from '../../project/world/intent';
import { sha256Digest } from '../../provenance/digest';
import { resolveSettings } from '../../settings';
import {
  collectWorldDependencies,
  planRegionalWorld,
  type ObjectSource,
  type RegionalError,
  type RegionalInput,
  type RegionalPack,
} from '../world/regional';
import { RegionalFailure } from '../world/regional/types';
import {
  openWorkspace,
  reject,
  type CompiledObject,
  type WorkspaceModuleSource,
} from './packWorkspace';
import { collectHookModuleClosure, readTopKind } from './units';
import { prepareDirectorySound, compilePreparedSound } from './sound';
import { prepareVfxEntry } from './compile';

export interface RegionalWorldSource extends WorkspaceModuleSource {
  /** Logical path of the world file. */
  readonly entryPath: string;
}

export type { CompiledObject };

/** The modules whose records the surfaces and sounds of the packs name. */
const recordModulesOf = (packs: readonly RegionalPack[]): readonly string[] =>
  packs.flatMap(({ content }) =>
    Object.values(content).flatMap((entry) => {
      if (entry.kind === 'block') return [entry.file];
      if (entry.kind === 'surface') return entry.layers.map((layer) => layer.block.path);
      return entry.kind === 'audio' ? entry.rules.map((rule) => rule.preset.path) : [];
    }),
  );

function bindWorldCues(
  loaded: readonly RegionalPack[],
  { read, cache, packages, filesByPath }: ReturnType<typeof openWorkspace>,
) {
  const cue = (id: string, kind: 'sound' | 'vfx', edge: string) => {
    const paths = new Set(
      loaded.flatMap(({ module }) => {
        const path = module.imports && Object.hasOwn(module.imports, id) && module.imports[id];
        return path ? [path] : [];
      }),
    );
    const [path] = paths;
    if (!path) throw new Error(`${edge}: no world pack imports ${kind} ${id}`);
    if (paths.size > 1) {
      const all = [...paths].sort(compareText).join(' and ');
      throw new Error(`${edge}: ${kind} ${id} is ambiguous between ${all}`);
    }
    if (readTopKind(path, read(path) ?? '', cache.topKinds) !== kind)
      throw new Error(`${edge}: ${path} imported as ${id} is not a ${kind}`);
    if (kind === 'sound')
      return {
        kind,
        sounds: compilePreparedSound(prepareDirectorySound(filesByPath, path), path).sounds,
      };
    const owner = packages.find((p) =>
      [...p.manifest.modules, ...p.manifest.entries].some(
        (f) => [p.root, f.path].filter(Boolean).join('/') === path,
      ),
    )!;
    const entry = { path, entry: { packageName: owner.name, entryName: id } };
    return { kind, prepared: prepareVfxEntry(entry, filesByPath, packages).prepared };
  };
  return cue;
}

function blockIdOf(object: CompiledObject) {
  if (object.kind !== 'model') return;
  const { model, entry } = object.product;
  return model.states || model.profile === 'block' ? entry.entryName : undefined;
}
/** Fails the build at the place in the world source that an error of the plan names. */
const refusalAt =
  (entryPath: string, originOf: ReturnType<typeof resolveWorldIntent>['originOf']) =>
  ({ code, message, span }: RegionalError): never => {
    const origin = originOf?.(span);
    const file = origin?.path ?? entryPath;
    const location = sourceLocation(file, span);
    if (origin) message = `[${origin.label}] ${message}`;
    throw new SourceFailureError([{ code, message, file, location }]);
  };

const dependenciesOf = (
  input: Parameters<typeof collectWorldDependencies>[0],
  refuse: (error: RegionalError) => never,
) => {
  try {
    return collectWorldDependencies(input);
  } catch (error) {
    if (error instanceof RegionalFailure) return refuse(error.detail);
    throw error;
  }
};

export const readRegionalWorld = (source: RegionalWorldSource) => {
  const { entryPath } = source;
  const workspace = openWorkspace(source);
  const { config, filesByPath, read, gridOf, loadPack, packages, cache, compile } = workspace;
  const world = read(entryPath);
  if (world === undefined) throw new Error(`Missing world source: ${entryPath}`);
  const parsed = parseWorldIntent(world, entryPath);
  if (!parsed.draft || parsed.diagnostics.length) reject(entryPath, parsed.diagnostics);
  const draft = parsed.draft!;
  const packs = new Map<string, RegionalPack>();
  const queue = draft.imports.flatMap(
    ({ path }) => resolveWorkspaceImport(packages, entryPath, path) ?? [],
  );
  // The queue grows while it is walked.
  for (const path of queue) {
    const text = read(path);
    if (packs.has(path) || text === undefined) continue;
    const pack = loadPack(text, path);
    packs.set(path, pack);
    queue.push(...pack.refers);
  }
  const loaded = [...packs.values()];
  const resolved = resolveWorldIntent(
    draft,
    loaded.map((pack) => pack.module),
    (owner, spec) => resolveWorkspaceImport(packages, owner, spec),
    ({ packPath, name }) => {
      const item = packs.get(packPath)?.content[name];
      return item?.kind === 'prop' && !!blockIdOf(compile(item.object));
    },
  );
  const intent = resolved.intent ?? reject(entryPath, resolved.diagnostics);
  const refuse = refusalAt(entryPath, resolved.originOf);
  const dependencies = dependenciesOf(
    { intent, packs: loaded, packages, readSource: read },
    refuse,
  );
  const settings = resolveSettings(config.settings, source.settings);
  const input: RegionalInput = {
    water: settings.water,
    floraDensity: settings.world.floraDensity,
    blocks: settings.blocks,
    intent,
    packs: loaded,
    objectOf: (path): ObjectSource => {
      const file = path.split('#')[0]!;
      if (readTopKind(file, read(file) ?? '', cache.topKinds) === 'structure') return gridOf(path);
      const object = compile(path);
      if (object.kind === 'structure') return object.product.grid;
      const { model, hooks } = object.product;
      const lightAnchors = hooks?.anchors.filter((a) => a.capability?.kind === 'ownership');
      return {
        ...model,
        ...(lightAnchors?.length && { lightAnchors }),
        blockId: blockIdOf(object),
      };
    },
  };
  const layOut = () => {
    const result = planRegionalWorld(input);
    return result.ok ? result.plan : refuse(result.error);
  };
  const whole = collectHookModuleClosure(
    [entryPath, ...recordModulesOf(loaded), ...defaultPaths(packages, 'world', entryPath)],
    filesByPath,
    packages,
  );
  const records = () => createRecordScope(whole, read, undefined, cache.recordModules);
  const inputDigest = sha256Digest(
    canonicalJsonString([
      dependencies.digest,
      settings,
      config.libraries ?? [],
      config.defaults ?? {},
      [...whole].sort(compareText).map((path) => [path, sha256Digest(read(path)!)]),
    ]),
  );
  const cue = bindWorldCues(loaded, workspace);
  const placeable = () =>
    dependencies.sources.filter((path) => {
      if (readTopKind(path, read(path) ?? '', cache.topKinds) !== 'model') return false;
      return blockIdOf(compile(path)) !== undefined;
    });
  const laid = { layOut, records, refuse, cue, placeable };
  return { intent, input, dependencies, inputDigest, read, gridOf, compile, ...laid };
};
