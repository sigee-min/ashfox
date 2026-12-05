import type { WorldCompiledBridge, WorldProduct } from '../../../../compiler/world/contract';
import { emit3dBridgeGeometry } from './worldBridge';
import type { TerrainMeshBuffers } from './worldBuffer';

/**
 * Emits the explicitly declared 3D bridge (deck top/soffit, side aprons, parapets, end caps,
 * abutments, and riverbed support piers) split across chunks by segment midpoint.
 */
export const emitExplicitBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  product?: WorldProduct,
): void => emit3dBridgeGeometry(bridge, buf, originX, originZ, spanM, product);
