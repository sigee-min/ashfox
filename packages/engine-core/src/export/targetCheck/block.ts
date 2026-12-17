import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS, type ProjectDocument } from '../../model';
import type { ExportAdaptedDocument } from '../adapter';
import { isIdentityPosition, isIdentityRotation, isIdentityScale } from '../../math/vec3';
import type { FindingSink } from '../../validation/contract';
import { javaPlaneBox, lowerJavaPlaneFace } from '../minecraft/javaPlane';

const validateJavaTextures = (document: ExportAdaptedDocument, add: FindingSink): void => {
  for (const [assetId, texture] of Object.entries(document.textures)) {
    if (texture.source.contentType !== 'image/png') {
      add({
        code: 'format.texture_type_unsupported',
        severity: 'error',
        message: 'Java resource-pack textures must be PNG files.',
        path: `textures.${assetId}.source.contentType`,
        assetIds: [assetId],
      });
    }
    if (texture.renderMode === 'additive' || texture.renderMode === 'layered') {
      add({
        code: 'format.render_mode_dropped',
        severity: 'warning',
        message: `Java block models cannot preserve the ${texture.renderMode} render mode; this texture renders as an ordinary lit surface.`,
        path: `textures.${assetId}.renderMode`,
        assetIds: [assetId],
      });
    }
  }
};

const validateJavaFaces = <Direction extends string>(
  faces: Readonly<
    Record<
      Direction,
      { readonly enabled: boolean; readonly textureId: string | null; readonly uv?: unknown }
    >
  >,
  directions: readonly Direction[],
  faceLabel: string,
  path: string,
  nodeId: string,
  add: FindingSink,
): void => {
  for (const direction of directions) {
    const face = faces[direction];
    if (!face.enabled) continue;
    if (face.textureId === null) {
      add({
        code: 'format.texture_binding_missing',
        severity: 'error',
        message: `Enabled ${faceLabel} require a texture.`,
        path: `${path}.faces.${direction}.textureId`,
        entityIds: [nodeId],
      });
    }
    if (!face.uv) {
      add({
        code: 'format.uv_missing',
        severity: 'error',
        message: `Enabled ${faceLabel} require an explicit UV rectangle.`,
        path: `${path}.faces.${direction}.uv`,
        entityIds: [nodeId],
      });
    }
  }
};

const validateJavaCubeBounds = (
  node: Extract<
    ProjectDocument['scene']['nodes'][string],
    { kind: 'cube'; geometryMode: 'axis-box' }
  >,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  const inflatedFrom = node.bounds.from.map(
    (value, index) => value + node.transform.position[index] - node.inflate,
  );
  const inflatedTo = node.bounds.to.map(
    (value, index) => value + node.transform.position[index] + node.inflate,
  );
  if (inflatedFrom.some((value, index) => value > inflatedTo[index])) {
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Java element bounds become reversed after applying inflate.',
      path: `${path}.inflate`,
      entityIds: [nodeId],
    });
  }
  if ([...inflatedFrom, ...inflatedTo].some((value) => value < -16 || value > 32)) {
    add({
      code: 'format.coordinate_overflow',
      severity: 'error',
      message: 'Java block element coordinates must remain between -16 and 32 after inflate.',
      path: `${path}.bounds`,
      entityIds: [nodeId],
    });
  }
};

const validateJavaCube = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>,
  nodeId: string,
  path: string,
  document: ExportAdaptedDocument,
  add: FindingSink,
): void => {
  const profile = document.formatProfile;
  if (profile.id !== 'minecraft.java_block') return;
  if (node.geometryMode !== 'axis-box') {
    add({
      code: 'format.unsupported_data',
      severity: 'error',
      message: 'Minecraft Java block output does not support oriented entity boxes.',
      path: `${path}.geometryMode`,
      entityIds: [nodeId],
    });
    return;
  }
  if (!isIdentityScale(node.transform.scale)) {
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: 'Java block export requires cube scale to be baked into bounds.',
      path: `${path}.transform.scale`,
      entityIds: [nodeId],
    });
  }
  if (node.mirror) {
    add({
      code: 'format.unsupported_data',
      severity: 'error',
      message: 'Java block export requires mirrored UVs to be baked into explicit face UVs.',
      path: `${path}.mirror`,
      entityIds: [nodeId],
    });
  }
  validateJavaCubeBounds(node, nodeId, path, add);
  validateJavaFaces(node.faces, CUBE_FACE_DIRECTIONS, 'Java faces', path, nodeId, add);
};

const validateJavaPlane = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'plane' }>,
  nodeId: string,
  path: string,
  document: ExportAdaptedDocument,
  add: FindingSink,
): void => {
  const profile = document.formatProfile;
  if (profile.id !== 'minecraft.java_block') return;
  if (!isIdentityScale(node.transform.scale))
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: 'Java block export requires plane scale to be baked into size.',
      path: `${path}.transform.scale`,
      entityIds: [nodeId],
    });
  const box = javaPlaneBox(node);
  if ([...box.from, ...box.to].some((value) => value < -16 || value > 32))
    add({
      code: 'format.coordinate_overflow',
      severity: 'error',
      message: 'Java block plane coordinates must remain between -16 and 32.',
      path: `${path}.size`,
      entityIds: [nodeId],
    });
  for (const side of PLANE_FACE_DIRECTIONS) {
    try {
      lowerJavaPlaneFace(node, box, side);
    } catch (error) {
      add({
        code: 'format.unsupported_data',
        severity: 'error',
        message: error instanceof Error ? error.message : String(error),
        path: `${path}.faces.${side}`,
        entityIds: [nodeId],
      });
    }
  }
  validateJavaFaces(node.faces, PLANE_FACE_DIRECTIONS, 'Java plane faces', path, nodeId, add);
};

const validateJavaBoneNode = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'bone' }>,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  if (
    !isIdentityPosition(node.transform.position) ||
    !isIdentityRotation(node.transform.rotation) ||
    !isIdentityScale(node.transform.scale)
  ) {
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: 'Java block export requires bone transforms to be baked into cubes.',
      path: `${path}.transform`,
      entityIds: [nodeId],
    });
  }
};

const validateSceneNodes = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if (!visibleNodeIds.has(nodeId) || node.kind === 'locator') continue;
    const path = `scene.nodes.${nodeId}`;
    if (node.kind === 'bone') validateJavaBoneNode(node, nodeId, path, add);
    else if (node.kind === 'plane') validateJavaPlane(node, nodeId, path, document, add);
    else if (node.kind === 'cube') validateJavaCube(node, nodeId, path, document, add);
    else {
      add({
        code: 'format.unsupported_data',
        severity: 'error',
        message: `Java block export cannot represent ${node.kind} primitives; only cube and plane nodes are supported.`,
        path,
        entityIds: [nodeId],
      });
    }
  }
};

export const validateJavaBlockProfile = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  if (document.formatProfile.id !== 'minecraft.java_block') return;
  validateJavaTextures(document, add);
  validateSceneNodes(document, visibleNodeIds, add);
};
