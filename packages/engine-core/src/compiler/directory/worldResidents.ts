import { WORLD_NPC_ARCHETYPES } from '../../../../../library/sdk/spec/worldManifest';
import { entryBucketViolation } from '../../project/directory/canonicalLayout';
import { isWorldPropModel } from '../../project/directory/closure';
import { inspectNativeSource } from '../../project/directory/source';
import type { WorldSourceUnit } from '../../project/world';
import { failWorldImport } from '../../project/world/parseSpec';
import type { WorldProduct } from '../world';
import { resolveImportPath } from '../../project/stdlib/resolve';

const ARCHETYPE_IDS: ReadonlySet<string> = new Set(WORLD_NPC_ARCHETYPES);

/** Resolved model source paths and the resident archetypes those sources provide. */
interface WorldModelImports {
  readonly byArchetype: ReadonlyMap<string, string>;
  readonly paths: readonly string[];
}

/**
 * Resolves the world’s explicit catalog props and resident models. A resident model provides
 * the archetype named by its id, which can only be imported once.
 */
export const resolveWorldModelImports = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
): WorldModelImports => {
  const byArchetype = new Map<string, string>();
  const paths = new Set<string>();
  for (const imp of unit.entryImports) {
    if (imp.kind !== 'model') continue;
    const path = resolveImportPath(entryPath, imp.path);
    if (!path || entryBucketViolation(path, 'model')) {
      return failWorldImport(entryPath, imp.span, 'model source under assets/models/', imp.path);
    }
    const source = readSource(path);
    if (source === undefined) {
      return failWorldImport(entryPath, imp.span, 'workspace model source', imp.path);
    }
    const meta = inspectNativeSource(source, path);
    paths.add(path);
    if (isWorldPropModel(meta)) continue;
    if (meta.kind !== 'model' || !ARCHETYPE_IDS.has(meta.id)) {
      return failWorldImport(
        entryPath,
        imp.span,
        'model providing a resident archetype or a catalog prop',
        imp.path,
        [...WORLD_NPC_ARCHETYPES],
      );
    }
    if (byArchetype.has(meta.id)) {
      return failWorldImport(entryPath, imp.span, 'one model import per archetype', meta.id);
    }
    byArchetype.set(meta.id, path);
  }
  return { byArchetype, paths: [...paths] };
};

/** Fails closed when residents need archetypes no world `model` import provides, naming each. */
export const assertWorldResidentModels = (
  unit: WorldSourceUnit,
  world: WorldProduct,
  entryPath: string,
  models: WorldModelImports,
): void => {
  const life = world.worldState.life;
  const missing = (life?.archetypes ?? []).filter((a) => !models.byArchetype.has(a));
  if (missing.length === 0) return;
  const settlement = life!.residents.find((r) => r.archetype === missing[0])!.settlement;
  failWorldImport(
    entryPath,
    unit.settlements.find((s) => s.name === settlement)!.span,
    `model imports providing resident archetypes for world "${unit.id}"`,
    `missing ${missing.join(', ')}`,
  );
};
