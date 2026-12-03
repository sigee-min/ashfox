import { CUBE_FACE_DIRECTIONS, type ProjectDocument } from '../../model';
import type { FindingSink } from '../../validation/contract';

type ActorCube = Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>;

const validateActorCubeFaceUv = (
  node: ActorCube,
  direction: (typeof CUBE_FACE_DIRECTIONS)[number],
  nodeId: string,
  path: string,
  targetName: string,
  add: FindingSink,
): void => {
  const face = node.faces[direction];
  if (node.boxUv && (!face.enabled || (face.rotation ?? 0) !== 0)) {
    add({
      code: 'format.unsupported_data',
      severity: 'error',
      message: `${targetName} box-UV cubes cannot disable or rotate the ${direction} face; use per-face UVs.`,
      path: `${path}.faces.${direction}`,
      entityIds: [nodeId],
    });
  }
  if (!node.boxUv && face.enabled && !face.uv) {
    add({
      code: 'format.uv_missing',
      severity: 'error',
      message: `Enabled ${targetName} per-face UVs require an explicit rectangle.`,
      path: `${path}.faces.${direction}.uv`,
      entityIds: [nodeId],
    });
  }
};

/** Box UV is exact only with every face enabled and unrotated and no mirror;
 * anything else must arrive as explicit per-face UVs, as the compiler emits it. */
export const validateActorCubeUv = (
  node: ActorCube,
  nodeId: string,
  path: string,
  targetName: string,
  add: FindingSink,
): void => {
  if (node.boxUv && !node.uvOffset) {
    add({
      code: 'format.uv_missing',
      severity: 'error',
      message: `${targetName} box-UV cubes require uvOffset.`,
      path: `${path}.uvOffset`,
      entityIds: [nodeId],
    });
  }
  if (node.mirror) {
    add({
      code: 'format.unsupported_data',
      severity: 'error',
      message: `${targetName} cube export requires mirrored UVs to be baked into explicit face UVs.`,
      path: `${path}.mirror`,
      entityIds: [nodeId],
    });
  }
  for (const direction of CUBE_FACE_DIRECTIONS)
    validateActorCubeFaceUv(node, direction, nodeId, path, targetName, add);
};
