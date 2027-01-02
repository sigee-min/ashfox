/**
 * The regional delivery of one world of a workspace: read the world, lay it out, resolve its
 * scene, and write it. Every consumer of a planned world goes through here; no encoder is chosen
 * here.
 */
export { spatialModel } from '../compiler/structure/meta/spatial';
export type { RegionalTarget } from '../../../library/sdk/spec/regionalIndex';
export { evaluateStructureQuality } from '../audit/structure/evaluate';
export { compileAmbienceSoundAssets } from '../compiler/world/ambienceAssets';
export { resolveWorldAmbience } from '../compiler/world/ambienceDesign';
export type { ModelCompileProduct } from '../compiler/directory/models';
export type { CompiledObject, RegionalWorldSource } from '../compiler/directory/regionalWorld';
export { openRegionalWorld, type RegionalWorld } from '../export/targets/gltf/world/regional/open';
export { regionalFacts, type RegionalFacts } from '../export/regionalFacts';
export { resolveRegionalViews } from '../export/regionalViews';
export {
  checkRegionalStructures,
  contextReach,
  encodeStructureArchetype,
  layerMips,
  leafReach,
  runRegionalJob,
  structureArchetype,
  writeRegional,
  type BuiltTile,
  type EncodedStructureArchetype,
  type KeptLeaf,
  type RegionalContext,
  type RegionalEncoder,
  type RegionalImage,
  type RegionalJob,
  type RegionalModel,
  type RegionalPool,
  type RegionalReport,
  type RegionalWrite,
  type StructureArchetypeRequest,
} from '../export/targets/gltf/world/regional';
export { waitForMeshoptEncoder } from '../export/targets/gltf/mesh/meshopt';
export {
  checkRegionalGround,
  type RegionalGroundCheck,
} from '../export/targets/gltf/world/regional/check';
export { regionalModelDraws, structureLayers } from '../export/targets/gltf/world/regional/maps';

export { openWorkspace } from '../compiler/directory/packWorkspace';
export type { RegionalPlan } from '../compiler/world/regional';
