import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS, type ProjectDocument } from '../../model';
import type { ExportAdaptedDocument } from '../adapter';
import type { FindingSink } from '../../validation/contract';
import { addFinding } from './animation';

const validateTextures = (document: ExportAdaptedDocument, add: FindingSink): void => {
  for (const [assetId, texture] of Object.entries(document.textures)) {
    const extra = { assetIds: [assetId] };
    if (texture.source.contentType !== 'image/png' && texture.source.contentType !== 'image/jpeg') {
      addFinding(
        add,
        'format.texture_type_unsupported',
        'error',
        `textures.${assetId}.source.contentType`,
        'Core glTF 2.0 export supports PNG and JPEG textures.',
        extra,
      );
    }
    if (texture.renderMode === 'additive' || texture.renderMode === 'layered') {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `textures.${assetId}.renderMode`,
        `glTF core cannot preserve the ${texture.renderMode} ashfox render mode.`,
        extra,
      );
    }
    if (texture.colorSpace !== 'srgb') {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `textures.${assetId}.colorSpace`,
        'glTF base-color and emissive texture export requires sRGB texture data.',
        extra,
      );
    }
  }
};

interface GltfCheckedFace {
  readonly enabled: boolean;
  readonly textureId: string | null;
  readonly uv?: unknown;
  readonly tintIndex?: unknown;
  readonly materialInstance?: string;
}

const unsupportedFaceMessage = (isPlane: boolean, hasTint: boolean): string =>
  !isPlane
    ? 'glTF cannot preserve Minecraft tint indices or material-instance names.'
    : hasTint
      ? 'glTF cannot preserve Minecraft plane tint indices.'
      : 'glTF only maps the canonical cutout material instance to alpha MASK.';

const validateFace = (
  face: GltfCheckedFace,
  direction: string,
  isPlane: boolean,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  if (!face.enabled) return;
  if (face.textureId !== null && !face.uv) {
    addFinding(
      add,
      'format.uv_missing',
      'error',
      `${path}.faces.${direction}.uv`,
      `Textured glTF ${isPlane ? 'plane' : 'cube'} faces require explicit UV rectangles.`,
      { entityIds: [nodeId], assetIds: [face.textureId] },
    );
  }
  const badMat =
    face.materialInstance !== undefined && (!isPlane || face.materialInstance !== 'cutout');
  if (face.tintIndex !== undefined || badMat) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${path}.faces.${direction}`,
      unsupportedFaceMessage(isPlane, face.tintIndex !== undefined),
      { entityIds: [nodeId] },
    );
  }
};

const validateFaces = <Direction extends string>(
  faces: Readonly<Record<Direction, GltfCheckedFace>>,
  directions: readonly Direction[],
  isPlane: boolean,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  for (const direction of directions) {
    validateFace(faces[direction], direction, isPlane, nodeId, path, add);
  }
};

const validateCube = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  if (node.mirror) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${path}.mirror`,
      'glTF cube export requires mirrored UVs to be baked into explicit face UVs.',
      { entityIds: [nodeId] },
    );
  }
  if (
    node.rescale ||
    node.shade === false ||
    (node.lightEmission !== undefined && node.lightEmission !== 0)
  ) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      path,
      'glTF cannot preserve Java rescale, disabled shading, or per-cube light emission hints.',
      { entityIds: [nodeId] },
    );
  }
  validateFaces(node.faces, CUBE_FACE_DIRECTIONS, false, nodeId, path, add);
};

export const validateGltfProfile = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  if (document.formatProfile.id !== 'gltf.2') return;
  validateTextures(document, add);
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if (!visibleNodeIds.has(nodeId)) continue;
    const path = `scene.nodes.${nodeId}`;
    if (node.kind === 'cube') validateCube(node, nodeId, path, add);
    else if (node.kind === 'plane')
      validateFaces(node.faces, PLANE_FACE_DIRECTIONS, true, nodeId, path, add);
    else if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
      validateFaces(node.faces, CUBE_FACE_DIRECTIONS, false, nodeId, path, add);
    }
  }
};
