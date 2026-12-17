import type { StructureCatalog } from '../compiler/structure/tiles';
export type { AssetProfile } from '../compiler/assets/contract';
export {
  pickAsset,
  type AssetCandidate,
  type AssetPick,
  type TagQuery,
} from '../compiler/assets/tagQuery';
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
export { compileExportedModuleTile, type SpriteLookupCache } from '../compiler/directory/models';
export { SPRITE_POLICY, SPRITE_PROFILES, SpriteInputError } from '../project/sprite/contract';
export const SPRITE_SIZES: ReadonlySet<number> = spriteSizes;
export type { SpriteProfile } from '../project/sprite/contract';
export type { SpriteProduct } from '../compiler/sprite/contract';
export { encodeRgbaBufferPng, spriteInspectSheetPng } from '../audit/sprite/sheet';
export { parseSpriteSource } from '../project/sprite/source';
export { evaluateSpriteQuality, formatSpriteGateFailure } from '../audit/sprite/evaluate';
export { evaluateTileStyle, type TileStyleSurface } from '../audit/sprite/tileStyle';
export { type AuditFinding, type AuditReport, type AuditSuggestedFix } from '../audit/contract';
export { evaluateAssetQuality, formatDeliveryGateFailure } from '../audit/model/evaluate';
export {
  evaluateGlbPerformance,
  inspectGlbPerformance,
  modelPerformanceKind,
  structurePerformanceKind,
  type GlbPerformanceKind,
  type GlbPerformanceMetrics,
} from '../audit/model/performance';
export { evaluateMotionQuality } from '../audit/model/motion';
export {
  buildStructureGlbBytes,
  exportStructureGltfResolved,
} from '../export/targets/gltf/structure/structureGltf';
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
export type { StructureAuditReport } from '../compiler/structure/contract';
export {
  type TrimProfileRegistry,
  resolveTrimProfile,
  type TrimProfile,
  type StructureTrimOptions,
} from '../compiler/structure/trim/profile';
export { resolveStructureTrimProfile } from '../compiler/structure/trim/gableTruss';
export { bakeStructureTile } from '../compiler/structure/mesh/atlasTiles';
export {
  buildPackedStructureAtlases,
  buildStructureTileTextures,
} from '../compiler/structure/mesh/atlasSheet';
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
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
): StructureProduct =>
  compileStructureUnitsWithAudit(
    catalog,
    rootPath,
    units,
    customModels,
    relative,
    evaluateStructureQuality,
  );
/** Compiles every own `designs` variant of a structure entry into its own audited product. */
export const compileStructureDesignVariants = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
): ReadonlyMap<string, StructureProduct> =>
  compileStructureDesignVariantsWithAudit(
    catalog,
    rootPath,
    units,
    customModels,
    relative,
    evaluateStructureQuality,
  );
export {
  VFX_UNIT_SCALE,
  type CompiledVfx,
  type CompiledVfxElement,
  type VfxBakedBurst,
  type VfxBlendMode,
} from '../vfx/contract';
export { compileVfxRecipe, readVfxRecipe } from '../vfx/compile';
export { vfxFlipbookFrameTime } from '../vfx/flipbook';
export { auditVfx } from '../vfx/audit';
export { evalScalarLifeCurve } from '../vfx/particleCurves';
export { resolveVfxBlendMode } from '../vfx/blendRuntime';
export { VFX_RUNTIME_BLEND, type VfxRuntimeBlend } from '../../../../packages/library/sdk/spec/vfx';
export { vfxClipSpans, vfxParticleLifeAt, type VfxParticleClip } from '../vfx/particleLife';
export { emitVfxGlb } from '../export/targets/gltf/vfx/vfxGltf';
export { emitVfxRuntimeSpec } from '../vfx/specEmit';
export { VfxInputError } from '../project/vfx/contract';
export { parseVfxSource } from '../project/vfx/source';
export { rollWorldEncounter } from '../sdk/encounterRoll';
export { vfxExportWarnings } from '../compiler/directory/models';
export { parseWorldSource, WorldInputError } from '../project/world';
export {
  solveArmTwoBoneIk,
  solveArmChainLocalIk,
  type ArmTwoBoneIkInput,
  type ArmTwoBoneIkResult,
  type ArmChainWorldQuats,
  type ArmChainLocalIkResult,
} from '../animation/ik2bone';
