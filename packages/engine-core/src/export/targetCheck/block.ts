import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS, type ProjectDocument } from '../../model';
import type { ExportAdaptedDocument } from '../adapter';
import { isIdentityPosition, isIdentityRotation, isIdentityScale } from '../../math/vec3';
import type { FindingSink } from '../../validation/contract';
import { javaPlaneBox, lowerJavaPlaneFace } from '../minecraft/javaPlane';
import { addFinding } from './animation';

const validateJavaTextures = (document: ExportAdaptedDocument, add: FindingSink): void => {
  for (const [assetId, texture] of Object.entries(document.textures)) {
    if (texture.source.contentType !== 'image/png') {
      addFinding(
        add,
        'format.texture_type_unsupported',
        'error',
        `textures.${assetId}.source.contentType`,
        'Java resource-pack textures must be PNG files.',
        { assetIds: [assetId] },
      );
    }
    if (texture.renderMode === 'additive' || texture.renderMode === 'layered') {
      addFinding(
        add,
        'format.render_mode_dropped',
        'warning',
        `textures.${assetId}.renderMode`,
        `Java block models cannot preserve the ${texture.renderMode} render mode; this texture renders as an ordinary lit surface.`,
        { assetIds: [assetId] },
      );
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
      addFinding(
        add,
        'format.texture_binding_missing',
        'error',
        `${path}.faces.${direction}.textureId`,
        `Enabled ${faceLabel} require a texture.`,
        { entityIds: [nodeId] },
      );
    }
    if (!face.uv) {
      addFinding(
        add,
        'format.uv_missing',
        'error',
        `${path}.faces.${direction}.uv`,
        `Enabled ${faceLabel} require an explicit UV rectangle.`,
        { entityIds: [nodeId] },
      );
    }
  }
};

const validateJavaCube = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  if (node.geometryMode !== 'axis-box') {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${path}.geometryMode`,
      'Minecraft Java block output does not support oriented entity boxes.',
      { entityIds: [nodeId] },
    );
    return;
  }
  if (!isIdentityScale(node.transform.scale)) {
    addFinding(
      add,
      'format.unbaked_transform',
      'error',
      `${path}.transform.scale`,
      'Java block export requires cube scale to be baked into bounds.',
      { entityIds: [nodeId] },
    );
  }
  if (node.mirror) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${path}.mirror`,
      'Java block export requires mirrored UVs to be baked into explicit face UVs.',
      { entityIds: [nodeId] },
    );
  }
  const inflatedFrom = node.bounds.from.map(
    (v, i) => v + node.transform.position[i] - node.inflate,
  );
  const inflatedTo = node.bounds.to.map((v, i) => v + node.transform.position[i] + node.inflate);
  if (inflatedFrom.some((v, i) => v > inflatedTo[i]!)) {
    addFinding(
      add,
      'cube.invalid_bounds',
      'error',
      `${path}.inflate`,
      'Java element bounds become reversed after applying inflate.',
      { entityIds: [nodeId] },
    );
  }
  if ([...inflatedFrom, ...inflatedTo].some((v) => v < -16 || v > 32)) {
    addFinding(
      add,
      'format.coordinate_overflow',
      'error',
      `${path}.bounds`,
      'Java block element coordinates must remain between -16 and 32 after inflate.',
      { entityIds: [nodeId] },
    );
  }
  validateJavaFaces(node.faces, CUBE_FACE_DIRECTIONS, 'Java faces', path, nodeId, add);
};

const validateJavaPlane = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'plane' }>,
  nodeId: string,
  path: string,
  add: FindingSink,
): void => {
  if (!isIdentityScale(node.transform.scale)) {
    addFinding(
      add,
      'format.unbaked_transform',
      'error',
      `${path}.transform.scale`,
      'Java block export requires plane scale to be baked into size.',
      { entityIds: [nodeId] },
    );
  }
  const box = javaPlaneBox(node);
  if ([...box.from, ...box.to].some((v) => v < -16 || v > 32)) {
    addFinding(
      add,
      'format.coordinate_overflow',
      'error',
      `${path}.size`,
      'Java block plane coordinates must remain between -16 and 32.',
      { entityIds: [nodeId] },
    );
  }
  for (const side of PLANE_FACE_DIRECTIONS) {
    try {
      lowerJavaPlaneFace(node, box, side);
    } catch (error) {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `${path}.faces.${side}`,
        error instanceof Error ? error.message : String(error),
        { entityIds: [nodeId] },
      );
    }
  }
  validateJavaFaces(node.faces, PLANE_FACE_DIRECTIONS, 'Java plane faces', path, nodeId, add);
};

export const validateJavaBlockProfile = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  if (document.formatProfile.id !== 'minecraft.java_block') return;
  validateJavaTextures(document, add);
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if (!visibleNodeIds.has(nodeId) || node.kind === 'locator') continue;
    const path = `scene.nodes.${nodeId}`;
    if (node.kind === 'bone') {
      if (
        !isIdentityPosition(node.transform.position) ||
        !isIdentityRotation(node.transform.rotation) ||
        !isIdentityScale(node.transform.scale)
      ) {
        addFinding(
          add,
          'format.unbaked_transform',
          'error',
          `${path}.transform`,
          'Java block export requires bone transforms to be baked into cubes.',
          { entityIds: [nodeId] },
        );
      }
    } else if (node.kind === 'plane') validateJavaPlane(node, nodeId, path, add);
    else if (node.kind === 'cube') validateJavaCube(node, nodeId, path, add);
    else {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        path,
        `Java block export cannot represent ${node.kind} primitives; only cube and plane nodes are supported.`,
        { entityIds: [nodeId] },
      );
    }
  }
};
