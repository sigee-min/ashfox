/**
 * The runtime files of one file a regional world places (#3721).
 *
 * The delivery gate grades a product that is delivered on its own. A file the workspace declares
 * as an entry is one, and passes the gate of its kind here too; a file a world only places is part
 * of the world.
 *
 * This is the only place an archetype file is made. It is one full-detail model with its own images:
 * shared textures and reduced levels change these bytes here, after the gate.
 */
import { exportStructureGlbParts, type CompiledObject } from '@ashfox/engine-core/exports/regional';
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

export const archetypeFiles = async (object: CompiledObject, delivered: boolean) => {
  if (object.kind === 'structure') {
    const { product } = object;
    if (delivered) assertStructureGate(product.id, product);
    const { exterior } = await exportStructureGlbParts(product, { includeLods: false });
    return [{ role: 'exterior.glb', bytes: exterior }];
  }
  const { product } = object;
  const name = product.entry.entryName;
  if (delivered) modelDeliveryStrategy.assertGate(name, product);
  const context = { buildKey: NO_BUILD };
  const { files } = await modelDeliveryStrategy.compileArtifacts(
    { name, format: 'glb' },
    product,
    context,
  );
  return files.flatMap(({ path, bytes }) => {
    const role = MODEL_ROLES[path.slice(name.length)];
    return role ? [{ role, bytes }] : [];
  });
};
