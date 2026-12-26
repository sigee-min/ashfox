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
  structureArchetype,
  type CompiledObject,
  type RegionalModel,
  type RegionalTarget,
} from '@ashfox/engine-core/exports/regional';
import { modelDeliveryStrategy } from '../bundle/delivery/model';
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
  object: CompiledObject,
  delivered: boolean,
  actions?: Readonly<Record<string, string>>,
): Promise<RegionalModel> => {
  if (object.kind === 'structure') {
    const { product, modelSources } = object;
    if (delivered) assertStructureGate(product.id, product);
    return {
      structure: structureArchetype(product, modelSources),
      volumes: product.hooks?.volumes,
    };
  }
  const { product } = object;
  const name = product.entry.entryName;
  if (delivered) modelDeliveryStrategy.assertGate(name, product);
  const targets: RegionalTarget[] = [];
  const context = {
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
    volumes: product.hooks?.volumes,
    physics: product.hooks?.colliders ? [product.model.scene, product.hooks.colliders] : undefined,
    targets,
    actions,
    files: files.flatMap(({ path, bytes }) => {
      const role = MODEL_ROLES[path.slice(name.length)];
      return role ? [{ role, bytes }] : [];
    }),
  };
};
