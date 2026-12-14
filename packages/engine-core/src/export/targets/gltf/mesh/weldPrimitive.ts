import { type WeldMeshInput, type WeldedMeshResult, weldIndexedMesh } from './weld';

interface WeldPrimitiveInput extends WeldMeshInput {
  readonly material?: number;
  readonly sourceNodeId?: string;
}

interface WeldedPrimitiveResult extends WeldedMeshResult {
  readonly material?: number;
  readonly sourceNodeId?: string;
}

/** Welds a primitive geometry record while preserving material and sourceNodeId metadata. */
export const weldPrimitiveGeometry = (primitive: WeldPrimitiveInput): WeldedPrimitiveResult => {
  const welded = weldIndexedMesh(primitive);
  return {
    ...welded,
    ...(primitive.material === undefined ? {} : { material: primitive.material }),
    ...(primitive.sourceNodeId === undefined ? {} : { sourceNodeId: primitive.sourceNodeId }),
  };
};
