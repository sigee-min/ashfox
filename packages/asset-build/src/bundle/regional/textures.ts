/**
 * The texture files of a regional world: the PNG sheets the tiles name, their KTX2 arrays and the
 * descriptor, in the shape the SDKs read today.
 *
 * The layers come from the writer's own index, so no tile is read back.
 */
import type { TerrainLayerIndex } from '@ashfox/engine-core/exports/world';
import type { Artifact } from '../contract';
import {
  TERRAIN_ARRAY_SLOT_SPECS,
  planTerrainSlots,
  type PlannedTerrainArrays,
} from '../delivery/terrainArrays';

/** Turns planned slots into their KTX2 arrays and the descriptor. */
type SlotEncoder = (plan: PlannedTerrainArrays) => Promise<readonly Artifact[]>;

export const regionalTextures =
  (encode: SlotEncoder) =>
  async (sheets: readonly Artifact[], index: TerrainLayerIndex): Promise<readonly Artifact[]> => {
    // A regional delivery has no `chunks/` directory.
    const specs = TERRAIN_ARRAY_SLOT_SPECS.map((slot) => ({
      ...slot,
      sourcePath: slot.sourcePath.replace('chunks/', ''),
      outputPath: slot.outputPath.replace('chunks/', ''),
    }));
    const sources = specs.map(
      (spec) => sheets.find((file) => file.path === spec.sourcePath)!.bytes,
    );
    const slots = planTerrainSlots(index, specs, sources);
    return [...sheets, ...(await encode({ layerIndex: index, slots }))];
  };
