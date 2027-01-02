/**
 * The regional delivery of a planned world (#3720): chunks, archetypes, coarse levels and one
 * index.
 *
 * Owner: export/targets/gltf/world/regional. The index format is in the SDK spec `regionalIndex`;
 * publishing the files is asset-build/bundle/regional.
 * Guarantees:
 * - Each column, structure, prop and flock is delivered once; a neighbour only refers to it.
 * - A parent is built from its four children alone. Tile borders are closed down to the floor.
 * - The same input gives the same bytes with any number of workers.
 * - Memory held does not grow with the area beyond one path to a root.
 */
export { runRegionalJob } from './tile';
export { coverageRefusal } from './coverage';
export { resolveRegionalScene } from './scene';
export type { ResolvedRegionalScene } from './scene';
export { checkRegionalStructures, encodeStructureArchetype, writeRegional } from './write';
export type {
  EncodedStructureArchetype,
  RegionalModel,
  RegionalReport,
  RegionalWrite,
  StructureArchetypeRequest,
} from './write';
export { layerMips } from './arrays';
export type { RegionalEncoder, RegionalImage } from './arrays';
export { structureArchetype } from '../../structure/structureArchetype';
export type { KeptLeaf, RegionalPool } from './walk';
export { contextReach, leafReach } from './reach';
export type { BuiltTile, RegionalContext, RegionalJob, RegionalSurfaces } from './types';
