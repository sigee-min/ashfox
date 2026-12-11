import { evaluateStructureQuality } from '../audit/structure/evaluate';
import {
  compileStructureDesignVariants as compileStructureDesignVariantsWithAudit,
  compileStructureUnits as compileStructureUnitsWithAudit,
  type StructureProduct,
} from '../compiler/structure';
import type { CompiledModel } from '../model/compiled';
import type { StructureSourceUnit } from '../project/structure';
import { SPRITE_SIZES as spriteSizes } from '../project/sprite/contract';

export { readSpriteDocument } from '../project/sprite/read';
export { compileSpriteDocument, spritePreviewPng } from '../compiler/sprite/compile';
export { compileExportedModuleTile, type SpriteLookupCache } from '../compiler/directory/sprite';
export { SPRITE_POLICY, SPRITE_PROFILES, SpriteInputError } from '../project/sprite/contract';
export const SPRITE_SIZES: ReadonlySet<number> = spriteSizes;
export type { SpriteProfile } from '../project/sprite/contract';
export type { SpriteProduct } from '../compiler/sprite/contract';
export { encodeRgbaBufferPng, spriteInspectSheetPng } from '../audit/sprite/sheet';
export { parseSpriteSource } from '../project/sprite/source';
export {
  evaluateSpriteQuality,
  evaluateTileStyle,
  formatSpriteGateFailure,
  type TileStyleSurface,
} from '../audit/sprite';
export {
  evaluateAssetQuality,
  evaluateCraftFloor,
  formatDeliveryGateFailure,
  type AuditFinding,
  type AuditReport,
  type AuditSuggestedFix,
} from '../audit';
export {
  evaluateGlbPerformance,
  inspectGlbPerformance,
  modelPerformanceKind,
  structurePerformanceKind,
  type GlbPerformanceKind,
  type GlbPerformanceMetrics,
} from '../audit/model/performance';
export { evaluateMotionQuality } from '../audit/model/motion';
export { buildStructureGlbBytes, exportStructureGltfResolved } from '../export/pipeline/structure';
export {
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  type MeshoptViewSpec,
} from '../export/targets/gltf/mesh/meshopt';
export {
  parseStructureSource,
  StructureInputError,
  type StructureSourceUnit,
} from '../project/structure';
export { evaluateStructureQuality } from '../audit/structure/evaluate';
export {
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type TreeSpeciesId,
  type TreeSpeciesMeta,
} from '../compiler/world/treeCatalog';
export type { StructureAuditReport } from '../compiler/structure/contract';
export {
  buildStructureBakedMesh,
  collectStructureCutBands,
  decodeStructureNbt,
  resolveStructureLayerMaterial,
  type PlayableStructureMeta,
  type StructureBakedMesh,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
} from '../compiler/structure';
export const compileStructureUnits = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
): StructureProduct =>
  compileStructureUnitsWithAudit(rootPath, units, customModels, relative, evaluateStructureQuality);
/** Compiles every own `designs` variant of a structure entry into its own audited product. */
export const compileStructureDesignVariants = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
): ReadonlyMap<string, StructureProduct> =>
  compileStructureDesignVariantsWithAudit(
    rootPath,
    units,
    customModels,
    relative,
    evaluateStructureQuality,
  );
export {
  DEFAULT_VFX_BUDGET,
  VFX_UNIT_SCALE,
  type CompiledVfx,
  type CompiledVfxElement,
  type VfxBakedBurst,
  type VfxBlendMode,
} from '../vfx/contract';
export { compileVfxRecipe, readVfxRecipe } from '../vfx/compile';
export { vfxFlipbookFrameTime } from '../vfx/flipbook';
export { auditVfx } from '../vfx/audit';
export { evalScalarLifeCurve } from '../vfx/particleGeo';
export { resolveVfxBlendMode } from '../vfx/blendRuntime';
export { VFX_RUNTIME_BLEND, type VfxRuntimeBlend } from '../../../../library/sdk/spec/vfx';
export { vfxClipSpans, vfxParticleLifeAt, type VfxParticleClip } from '../vfx/particleLife';
export { emitVfxGlb } from '../export/targets/gltf/vfx/vfxGltf';
export { emitVfxRuntimeSpec } from '../vfx/specEmit';
export { VFX_PALETTES } from '../vfx/presets';
export { VfxInputError } from '../project/vfx/contract';
export { parseVfxSource } from '../project/vfx/source';
export { prepareWorldWorkspaceEntry } from '../compiler/directory/compile';
export { resolveWorldStructures } from '../compiler/directory/world';
export { rollWorldEncounter } from '../sdk/encounterRoll';
export { vfxExportWarnings } from '../compiler/directory/vfx';
export { parseWorldSource, WorldInputError } from '../project/world';
export { compileWorld, type WorldProduct, type WorldStructureCatalog } from '../compiler/world';
export { resolveWorldAmbience, type ResolvedWorldAmbience } from '../compiler/world/ambienceDesign';
export {
  compileAmbienceSoundAssets,
  type AmbienceCompiledSound,
} from '../compiler/world/ambienceAssets';
export {
  assembleWorldGltfBundle,
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
  type WorldChunkArtifact,
  type WorldGltfBundle,
} from '../export/targets/gltf/world/worldGltf';
export {
  buildWorldViewGltfBundle,
  selectVisibleSettlementStructures,
  selectVisibleWorldChunks,
  type WorldViewFrustum,
} from '../export/targets/gltf/world/worldViewScope';
export { buildDeclaredCanopyGlb } from '../export/targets/gltf/world/worldCanopy';
export { buildWorldHorizonGlb } from '../export/targets/gltf/world/worldHorizon';
export {
  buildTerrainPbrAtlas,
  compileTerrainTileSurfaces,
  terrainTileModule,
} from '../export/targets/gltf/world/worldAtlas';
export type { WorldChunkMeta } from '../export/targets/gltf/world/worldChunk';
export { renderWorldTopMapPng } from '../export/targets/gltf/world/worldQa';
export {
  computeWorldPlayableBounds,
  resolveWorldCameraFraming,
  resolveWorldCameraSpawn,
  type WorldCameraOptions,
} from '../export/targets/gltf/world/worldQaCam';
export * from './worldSdk';
export { evaluateWorldAudit } from '../audit/world/evaluate';
export {
  solveArmTwoBoneIk,
  solveArmChainLocalIk,
  type ArmTwoBoneIkInput,
  type ArmTwoBoneIkResult,
  type ArmChainWorldQuats,
  type ArmChainLocalIkResult,
} from '../animation/ik2bone';
