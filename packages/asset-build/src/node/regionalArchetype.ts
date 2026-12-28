/**
 * The model of one file a regional world places (#3721).
 *
 * The delivery gate grades a product that is delivered on its own. A file the workspace declares
 * as an entry is one, and passes the gate of its kind here too; a file a world only places is part
 * of the world.
 *
 * A model is delivered at full detail only. A structure samples the array its world shares; a
 * model keeps its own images, which the writer moves out of its GLB.
 */
import {
  spatialModel,
  structureArchetype,
  type CompiledObject,
  type RegionalModel,
  type RegionalTarget,
} from '@ashfox/engine-core/exports/regional';
import type { RegionalCache } from './regionalCache';
import { modelDeliveryStrategy, openModelProject } from '../bundle/delivery/model';
import { assertStructureGate } from '../bundle/delivery/structure';

/** An archetype file is a function of its model alone, so it carries no build identity. */
const NO_BUILD = `sha256:${'0'.repeat(64)}`;

/** The runtime role of each file of a delivered model, by what follows its name. */
const MODEL_ROLES: Readonly<Record<string, string>> = {
  '.glb': 'exterior.glb',
  '.bat.bin': 'bat.bin',
  '.bat.json': 'bat.json',
};

export const regionalModel = async (
  { reuse, identify }: RegionalCache,
  object: CompiledObject,
  delivered: boolean,
  actions?: Readonly<Record<string, string>>,
): Promise<RegionalModel> => {
  if (object.kind === 'structure') {
    const { product, modelSources } = object;
    if (delivered) assertStructureGate(product.id, product);
    const structure = structureArchetype(product, modelSources);
    const key = identify?.(object);
    const part =
      (role: 'glb' | 'interior'): typeof structure.glb =>
      async (layers, targets, trim) => {
        const result = await reuse(
          'archetype',
          [key, role, layers, !!trim],
          async () => {
            const own: RegionalTarget[] = [];
            const ranges: typeof trim = trim && {};
            const bytes = await structure[role]!(layers, own, ranges);
            return { bytes, own, ranges };
          },
          (value) => value.bytes.length,
        );
        targets?.push(...result.own);
        if (trim && result.ranges) Object.assign(trim, result.ranges);
        return result.bytes;
      };
    return {
      structure: {
        ...structure,
        glb: part('glb'),
        interior: structure.interior && part('interior'),
      },
      volumes: product.hooks?.volumes,
    };
  }
  const { product } = object;
  const name = product.entry.entryName;
  if (delivered) modelDeliveryStrategy.assertGate(name, product);
  const opened = openModelProject(product, NO_BUILD);
  const { buildKey, productHash } = opened.project.build;
  const encoded = await reuse(
    'archetype',
    [buildKey, productHash, product.hooks, product.telemetry?.rigContract, actions],
    async () => {
      const targets: RegionalTarget[] = [];
      const context = {
        resolveModelProject: () => opened,
        actions,
        regionalTargets: targets,
        buildKey: NO_BUILD,
        includeLods: false,
      };
      const { files } = await modelDeliveryStrategy.compileArtifacts(
        { name, format: 'glb' },
        product,
        context,
      );
      return {
        targets,
        files: files.flatMap(({ path, bytes }) => {
          const role = MODEL_ROLES[path.slice(name.length)];
          return role ? [{ role, bytes }] : [];
        }),
      };
    },
    (value) => value.files.reduce((n, f) => n + f.bytes.length, 0),
  );
  return {
    volumes: product.hooks?.volumes,
    physics: product.hooks?.colliders
      ? spatialModel(product.model.scene, product.hooks.colliders)
      : undefined,
    actions,
    ...encoded,
  };
};
