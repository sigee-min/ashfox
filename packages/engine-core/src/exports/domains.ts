import { evaluateStructureQuality } from '../audit/structure/evaluate';
import {
  compileStructureUnits as compileStructureUnitsWithAudit,
  type StructureProduct,
} from '../compiler/structure';
import type { CompiledModel } from '../model/compiled';
import type { StructureSourceUnit } from '../project/structure';

export { readSpriteDocument } from '../project/sprite/read';
export { compileSpriteDocument, spritePreviewPng } from '../compiler/sprite/compile';
export { SPRITE_POLICY, SPRITE_PROFILES, SpriteInputError } from '../project/sprite/contract';
export type {
  SpriteDiagnostic,
  SpriteDocument,
  SpriteNineSlice,
  SpriteProfile,
} from '../project/sprite/contract';
export type {
  SpriteAuthoringTelemetry,
  SpriteBuild,
  SpriteProduct,
  SpriteReceipt,
} from '../compiler/sprite/contract';
export { encodeRgbaBufferPng, spriteInspectSheetPng } from '../audit/sprite/sheet';
export { parseSpriteSource } from '../project/sprite/source';
export {
  DEFAULT_SPRITE_THRESHOLD,
  evaluateSpriteQuality,
  formatSpriteGateFailure,
  type SpriteAuditDeduction,
  type SpriteAuditGateId,
  type SpriteAuditGateResult,
  type SpriteAuditOptions,
  type SpriteAuditPillarId,
  type SpriteAuditPillarReport,
  type SpriteAuditReport,
} from '../audit/sprite';
export {
  evaluateAssetQuality,
  evaluateCraftFloor,
  formatDeliveryGateFailure,
  type AuditDeduction,
  type AuditFinding,
  type AuditGateId,
  type AuditGateResult,
  type AuditModelInput,
  type AuditOptions,
  type AuditPillarId,
  type AuditPillarReport,
  type AuditProfileSource,
  type AuditReport,
  type AuditSubmetric,
  type AuditSuggestedFix,
  type CraftCheckId,
  type CraftFloorCheck,
  type CraftFloorReport,
  type QualityGrade,
} from '../audit';
export {
  evaluateGlbPerformance,
  inspectGlbPerformance,
  type GlbPerformanceBudget,
  type GlbPerformanceKind,
  type GlbPerformanceMetrics,
  type GlbPerformanceOptions,
  type GlbPerformanceReport,
  type GlbPerformanceViolation,
} from '../audit/model/performance';
export { evaluateMotionQuality, type MotionAuditInput } from '../audit/model/motion';
export {
  buildStructureGlbBytes,
  exportStructureGltfResolved,
  type StructureGltfOptions,
} from '../export/pipeline/structure';
export {
  parseStructureSource,
  StructureInputError,
  type StructureDiagnosticDetail,
  type StructureSourceUnit,
} from '../project/structure';
export { evaluateStructureQuality } from '../audit/structure/evaluate';
export type { StructureAuditMetrics, StructureAuditReport } from '../compiler/structure/contract';
export {
  buildStructureBakedMesh,
  collectStructureCutBands,
  compileStructureUnits as compileStructureUnitsRaw,
  decodeStructureNbt,
  encodeStructureNbt,
  type DecodedStructureNbt,
  type PlayableStructureMeta,
  type StructureBakedBatch,
  type StructureBakedMesh,
  type StructureCustomPlacement,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
  type StructurePropInstance,
} from '../compiler/structure';
export const compileStructureUnits = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
): StructureProduct =>
  compileStructureUnitsWithAudit(rootPath, units, customModels, relative, evaluateStructureQuality);
export {
  DEFAULT_VFX_BUDGET,
  VFX_KIND,
  VFX_SCHEMA_VERSION,
  type CompiledVfx,
  type CompiledVfxElement,
  type VfxBakedBurst,
  type VfxBlendMode,
  type VfxBudget,
  type VfxFlipbookManifest,
  type VfxLifeStop,
  type VfxPalette,
  type VfxRecipe,
  type VfxRuntimeStats,
} from '../vfx/contract';
export { compileVfxRecipe, readVfxRecipe } from '../vfx/compile';
export { auditVfx, type VfxAuditReport } from '../vfx/audit';
export { evalScalarLifeCurve } from '../vfx/particleGeo';
export { emitVfxGlb } from '../export/targets/gltf/vfx/vfxGltf';
export {
  emitBedrockParticleSpecs,
  emitVfxRuntimeSpec,
  type BedrockParticleSpec,
  type VfxRuntimeSpec,
} from '../vfx/specEmit';
export { VFX_PALETTES, VFX_SHOWCASE_PRESETS } from '../vfx/presets';
export { VfxInputError, type VfxSourceUnit } from '../project/vfx/contract';
export { parseVfxSource } from '../project/vfx/source';
export { prepareWorldWorkspaceEntry } from '../compiler/directory/compile';
export { parseWorldSource, WorldInputError } from '../project/world';
export type { WorldInputDiagnostic, WorldSourceUnit } from '../project/world';
export { compileWorld, type WorldProduct } from '../compiler/world';
export {
  assembleWorldGltfBundle,
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
  type WorldChunkArtifact,
  type WorldGltfBundle,
} from '../export/targets/gltf/world/worldGltf';
export { buildDeclaredCanopyGlb } from '../export/targets/gltf/world/worldCanopy';
export { buildWorldHorizonGlb } from '../export/targets/gltf/world/worldMesh';
export type { WorldChunkMeta } from '../export/targets/gltf/world/worldChunk';
export {
  renderWorldPerspectivePng,
  renderWorldTopMapPng,
} from '../export/targets/gltf/world/worldQa';
export { evaluateWorldAudit } from '../audit/world';
export type { WorldAuditGateId, WorldAuditGateResult, WorldAuditReport } from '../audit/world';
