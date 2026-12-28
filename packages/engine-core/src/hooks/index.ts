export {
  HOOKS_DOCUMENT_SCHEMA_VERSION,
  type HookCompiledValue,
  type HookSchemaDecl,
  type HookSourceUnit,
  type HooksDocument,
} from './contract';
export { parseHooksSource } from './parse';
export type { ModelArmorMeta, ModelRigMeta } from './armor/contract';
export { checkWorkspaceModularity } from './modularityGuard';
export { summarizeSourceModularity, type SourceModularitySummary } from './modularityScan';
export {
  collectWorkspaceHookSchemas,
  compileHooksForWorkspaceFile,
  emptyHooksDocument,
  hasHooksContent,
  summarizeHookSchemas,
  type HookSchemaSummary,
  type WorkspaceHookSourceReader,
} from './resolve';
