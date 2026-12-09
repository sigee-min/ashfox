export { collectStructureCutBands, compileStructureUnits } from './compile';
export { compileStructureDesignVariants, evaluateStructureDesignGrids } from './designVariants';
export { buildStructureBakedMesh } from './mesh/greedyMesh';
export { resolveStructureLayerMaterial } from './layerMaterial';
export { decodeStructureNbt } from './meta/nbt';
export type {
  PlayableStructureMeta,
  StructureAuditEvaluator,
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
  StructureProduct,
} from './contract';
