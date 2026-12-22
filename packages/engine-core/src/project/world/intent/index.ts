/**
 * Owner: #3715 (domain-neutral world intent grammar and pack resolution).
 * Guarantees: one field table, shared token stream, immutable WorldIntent with spans and symbols.
 */
export { parseWorldIntent } from './parse';
export type { ParsedWorldDraft, WorldParseResult } from './parse';
export { resolveWorldIntent } from './resolve';
export type { WorldResolveResult } from './resolve';
export {
  WORLD_BLOCK_KINDS,
  WORLD_BLOCK_RULES,
  WORLD_FIELD_TABLE,
  formatWorldGrammarCard,
} from './schema';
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
  WorldExteriorPort,
  WorldFieldSpec,
  WorldImportSpec,
  WorldIntentDiagnostic,
  WorldPackExport,
  WorldPackKind,
  WorldPackModule,
  WorldResolvedRef,
} from './types';
