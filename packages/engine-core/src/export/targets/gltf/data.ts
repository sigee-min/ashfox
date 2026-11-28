/** One target-local primitive batch before scene assembly. */
export interface GltfPrimitiveData {
  positions: ArrayLike<number>;
  normals: ArrayLike<number>;
  uvs?: ArrayLike<number>;
  joints?: ArrayLike<number>;
  material?: number;
  indices: ArrayLike<number>;
  sourceNodeId?: string;
}
