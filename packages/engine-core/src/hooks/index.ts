export * from './contract';
export { parseHooksSource, type HookParseOptions } from './parse';
export {
  ARMOR_MIN_CLEARANCE_U,
  ARMOR_PIECE_META_SCHEMA_ID,
  ARMOR_PIECE_RIG_NAME,
  ARMOR_RIG_SLOTS,
  BIPED_ARMOR_SLOTS,
  QUADRUPED_ARMOR_SLOTS,
  getArmorSlotsForRig,
  isArmorPieceMetaSchema,
  isArmorRigContract,
  isArmorSlotForRig,
  isArmorSlotName,
  validateArmorClearance,
  validateArmorSlotForCanonicalRig,
  type ArmorRigContractName,
  type ArmorSlotId,
  type ArmorValidationIssue,
  type BipedArmorSlotId,
  type ModelArmorMeta,
  type ModelRigMeta,
  type QuadrupedArmorSlotId,
} from './armor/contract';
export {
  STD_ARMOR_PIECE_META_SCHEMA,
  STD_COURTYARD_SCHEMA,
  STD_DOOR_HINGE_SCHEMA,
  STD_DOOR_SLIDE_SCHEMA,
  STD_ENTRY_SCHEMA,
  STD_HITBOX_SCHEMA,
  STD_ROAD_SCHEMA,
  STD_SCHEMAS,
  STD_SCHEMA_MAP,
  STD_SFX_SCHEMA,
  STD_SIT_SCHEMA,
  STD_STATION_SCHEMA,
  STD_TOGGLE_LIGHT_SCHEMA,
  STD_WALL_JOIN_SCHEMA,
  getStdSchema,
} from './stdSchemas';
export {
  buildObbFromBox,
  detectTransformCycles,
  facingToNormal,
  facingToYawDegrees,
  obbToAabb,
  propagateHooksTransforms,
  transformAnchor,
  transformDirection,
  transformPoint,
  transformVolume,
  transformZone,
} from './transform';
export { validateHooksUnit } from './validate';
export {
  isValidAssetReference,
  isValidMcBlockState,
  isValidMcBlockTemplate,
} from './validateChecks';
export {
  checkWorkspaceModularity,
  type BoilerplateBlockKind,
  type BoilerplateOccurrence,
  type DuplicateBoilerplateGroup,
  type ModularityFileInput,
  type ModularityGuardOptions,
  type ModularityGuardResult,
} from './modularityGuard';
export {
  normalizeWorkspacePath,
  summarizeSourceModularity,
  type SourceModularitySummary,
} from './modularityScan';
export {
  buildHooksBoneContext,
  collectUsedHookAliases,
  collectWorkspaceHookSchemas,
  compileHooksForWorkspaceFile,
  emptyHooksDocument,
  hasHooksContent,
  summarizeHookSchemas,
  type CompiledWorkspaceHooksResult,
  type HookSchemaSummary,
  type WorkspaceHookFile,
  type WorkspaceHookSourceReader,
} from './resolve';
