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
import { isStdLibraryLogicalPath } from '../../project/stdlib/resolve';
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
import {
  openWorkspace,
  reject,
  type CompiledObject,
  type WorkspaceModuleSource,
} from './packWorkspace';
import { collectHookModuleClosure } from './units';

export interface RegionalWorldSource extends WorkspaceModuleSource {
  /** Logical path of the world file. */
  readonly entryPath: string;
}

export type { CompiledObject };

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
      if (object.kind === 'structure') return object.product.grid;
      const { model, hooks } = object.product;
      const lightAnchors = hooks?.anchors.filter((a) => a.schema === 'std.toggle_light');
      return lightAnchors?.length ? { ...model, lightAnchors } : model;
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
