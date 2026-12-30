/**
 * Owner: #3715 (domain-neutral world intent grammar and pack resolution).
 * Guarantees: field tables, shared token stream, immutable packs and WorldIntent with spans.
 */
export { parseWorldIntent } from './parse';
export type { ParsedWorldDraft } from './parse';
export { readWorldPack, readWorldPackImports, type WorldPackModules } from './packRead';
export { WORLD_PACK_KINDS, WORLD_PACK_TABLE } from './packSchema';
export type { WorldPackKindRule } from './packSchema';
export { hasValidExteriorPort } from './packs';
export { worldGeometrySource } from './preview';
export { resolveWorldIntent } from './resolve';
export { WORLD_BLOCK_KINDS, WORLD_BLOCK_RULES, WORLD_LENS_TABLE } from './schema';
export type {
  WorldBlockFields,
  WorldBlockIntent,
  WorldBlockKind,
  WorldBlockRule,
  WorldIntent,
  WorldNamedBlockKind,
} from './schema';
export type {
  CardinalDir,
  DiagSink,
  WorldActorBehaviour,
  WorldAmbienceRule,
  WorldBlockRef,
  WorldContentRef,
  WorldEdge,
  WorldStreet,
  WorldDecoration,
  WorldGround,
  WorldSurfaceLayer,
  WorldExteriorPort,
  WorldFieldSpec,
  WorldImportSpec,
  WorldIntentDiagnostic,
  WorldPack,
  WorldPackContent,
  WorldPackExport,
  WorldPackKind,
  WorldPackModule,
  WorldResolvedRef,
  WorldSolvedStructure,
  WorldTerrainPreset,
  WorldThreshold,
} from './types';
