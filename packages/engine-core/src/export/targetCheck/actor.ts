import { compareText } from '@ashfox/internal-contracts';
import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS, type ProjectDocument } from '../../model';
import type { ExportAdaptedDocument } from '../adapter';
import { isMirrorScale } from '../adapter/mirrorBake';
import { isIdentityPosition, isIdentityScale } from '../../math/vec3';
import type { FindingSink } from '../../validation/contract';
import { addFinding } from './animation';

type ActorCube = Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>;

const validateActorCubeUv = (
  node: ActorCube,
  nodeId: string,
  path: string,
  targetName: string,
  add: FindingSink,
): void => {
  if (node.boxUv && !node.uvOffset) {
    addFinding(
      add,
      'format.uv_missing',
      'error',
      `${path}.uvOffset`,
      `${targetName} box-UV cubes require uvOffset.`,
      { entityIds: [nodeId] },
    );
  }
  if (node.mirror) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${path}.mirror`,
      `${targetName} cube export requires mirrored UVs to be baked into explicit face UVs.`,
      { entityIds: [nodeId] },
    );
  }
  for (const direction of CUBE_FACE_DIRECTIONS) {
    const face = node.faces[direction];
    if (node.boxUv && (!face.enabled || (face.rotation ?? 0) !== 0)) {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `${path}.faces.${direction}`,
        `${targetName} box-UV cubes cannot disable or rotate the ${direction} face; use per-face UVs.`,
        { entityIds: [nodeId] },
      );
    }
    if (!node.boxUv && face.enabled && !face.uv) {
      addFinding(
        add,
        'format.uv_missing',
        'error',
        `${path}.faces.${direction}.uv`,
        `Enabled ${targetName} per-face UVs require an explicit rectangle.`,
        { entityIds: [nodeId] },
      );
    }
  }
};

const validateSingleTextureSpace = (
  document: ExportAdaptedDocument,
  targetName: string,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const nodesByTexture = new Map<string, Set<string>>();
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if ((node.kind !== 'cube' && node.kind !== 'plane') || !visibleNodeIds.has(nodeId)) continue;
    for (const face of Object.values(node.faces)) {
      if (!face.enabled || face.textureId === null) continue;
      const ids = nodesByTexture.get(face.textureId) ?? new Set<string>();
      ids.add(nodeId);
      nodesByTexture.set(face.textureId, ids);
    }
  }
  if (nodesByTexture.size <= 1) return;
  const textureIds = [...nodesByTexture.keys()].sort(compareText);
  addFinding(
    add,
    'format.unsupported_data',
    'error',
    'scene.nodes',
    `${targetName} geometry has one UV space bound to one texture, but visible faces sample ${textureIds.length} textures (${textureIds.join(', ')}).`,
    {
      assetIds: textureIds,
      entityIds: [...new Set(textureIds.flatMap((id) => [...nodesByTexture.get(id)!]))].sort(
        compareText,
      ),
      fix: 'Pack the surfaces into one texture atlas for Minecraft actor targets.',
    },
  );
};

const validateActorCube = (
  node: ActorCube,
  nodeId: string,
  path: string,
  targetName: string,
  textureCount: number,
  add: FindingSink,
): void => {
  if (!isIdentityScale(node.transform.scale)) {
    addFinding(
      add,
      'format.unbaked_transform',
      'error',
      `${path}.transform.scale`,
      `${targetName} cube scale must be baked into bounds.`,
      { entityIds: [nodeId] },
    );
  }
  validateActorCubeUv(node, nodeId, path, targetName, add);
  const hasTexturedFace = CUBE_FACE_DIRECTIONS.some(
    (d) => node.faces[d].enabled && node.faces[d].textureId !== null,
  );
  if (textureCount > 0 && !hasTexturedFace) {
    addFinding(
      add,
      'format.texture_missing',
      'warning',
      `${path}.faces`,
      `${targetName} cube "${node.name}" has no texture and will export without visible surface art.`,
      { entityIds: [nodeId], fix: 'Author a texture and bind it to the enabled cube faces.' },
    );
  }
};

const validateActorPlane = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'plane' }>,
  nodeId: string,
  path: string,
  targetName: string,
  textureCount: number,
  add: FindingSink,
): void => {
  if (!isIdentityScale(node.transform.scale)) {
    addFinding(
      add,
      'format.unbaked_transform',
      'error',
      `${path}.transform.scale`,
      `${targetName} plane scale must be baked into size.`,
      { entityIds: [nodeId] },
    );
  }
  let textured = false;
  for (const direction of PLANE_FACE_DIRECTIONS) {
    const face = node.faces[direction];
    if (!face.enabled) continue;
    if (!face.uv) {
      addFinding(
        add,
        'format.uv_missing',
        'error',
        `${path}.faces.${direction}.uv`,
        `Enabled ${targetName} plane faces require an explicit UV rectangle.`,
        { entityIds: [nodeId] },
      );
    }
    if (face.textureId !== null) textured = true;
    if (
      node.tags?.includes('canonical-presentation') === true &&
      face.materialInstance !== 'cutout'
    ) {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `${path}.faces.${direction}.materialInstance`,
        `${targetName} canonical alpha planes require the cutout material instance.`,
        { entityIds: [nodeId] },
      );
    }
  }
  if (textureCount > 0 && !textured) {
    addFinding(
      add,
      'format.texture_missing',
      'warning',
      `${path}.faces`,
      `${targetName} plane "${node.name}" has no texture.`,
      { entityIds: [nodeId] },
    );
  }
};

const validateActorNamedNode = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'bone' | 'locator' }>,
  nodeId: string,
  path: string,
  targetName: string,
  seenNames: Map<string, string>,
  add: FindingSink,
): void => {
  const existing = seenNames.get(node.name);
  if (existing) {
    addFinding(
      add,
      'format.invalid_identifier',
      'error',
      `${path}.name`,
      `${targetName} ${node.kind} name "${node.name}" is duplicated.`,
      { entityIds: [existing, nodeId] },
    );
  }
  seenNames.set(node.name, nodeId);
  if (node.kind === 'locator') {
    if (node.parentId === null) {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `${path}.parentId`,
        `${targetName} locators must be parented to a bone.`,
        { entityIds: [nodeId] },
      );
    }
    if (!isIdentityScale(node.transform.scale)) {
      addFinding(
        add,
        'format.unbaked_transform',
        'error',
        `${path}.transform.scale`,
        `${targetName} locators cannot carry scale.`,
        { entityIds: [nodeId] },
      );
    }
    return;
  }
  const mirrored =
    isIdentityPosition(node.transform.position) && isMirrorScale(node.transform.scale);
  if (!isIdentityPosition(node.transform.position) || !isIdentityScale(node.transform.scale)) {
    addFinding(
      add,
      'format.unbaked_transform',
      'error',
      `${path}.transform`,
      mirrored
        ? `${targetName} cannot fold this left-handed (mirrored) bone frame into its descendants: they hold planes, oriented cubes, custom primitives or entity-space rotation channels. Mount that geometry through a right-handed socket.`
        : `${targetName} bone position and scale must be baked; pivot and rotation remain supported.`,
      { entityIds: [nodeId] },
    );
  }
};

const validateScene = (
  document: ExportAdaptedDocument,
  targetName: string,
  textureCount: number,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const boneNames = new Map<string, string>();
  const locatorNames = new Map<string, string>();
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if (!visibleNodeIds.has(nodeId)) continue;
    const path = `scene.nodes.${nodeId}`;
    if (node.kind === 'bone')
      validateActorNamedNode(node, nodeId, path, targetName, boneNames, add);
    else if (node.kind === 'locator')
      validateActorNamedNode(node, nodeId, path, targetName, locatorNames, add);
    else if (node.kind === 'plane')
      validateActorPlane(node, nodeId, path, targetName, textureCount, add);
    else if (node.kind === 'cube')
      validateActorCube(node, nodeId, path, targetName, textureCount, add);
    else {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        path,
        `${targetName} cannot export ${node.kind} primitives; only cube and plane nodes are supported.`,
        { entityIds: [nodeId] },
      );
    }
  }
  const hasVisibleLooseCube = Object.values(document.scene.nodes).some(
    (node) => node.kind === 'cube' && node.visible && node.parentId === null,
  );
  const syntheticCollision = boneNames.get('ashfox_root');
  if (hasVisibleLooseCube && syntheticCollision) {
    addFinding(
      add,
      'format.invalid_identifier',
      'error',
      `scene.nodes.${syntheticCollision}.name`,
      `${targetName} reserves bone name "ashfox_root" when visible root cubes exist.`,
      { entityIds: [syntheticCollision] },
    );
  }
};

export const validateMinecraftActorProfile = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const profile = document.formatProfile;
  if (profile.id !== 'minecraft.bedrock' && profile.id !== 'minecraft.java.geckolib5') return;
  const targetName = profile.id === 'minecraft.bedrock' ? 'Bedrock' : 'GeckoLib 5';
  const textureCount = Object.keys(document.textures).length;
  if (textureCount === 0) {
    addFinding(
      add,
      'format.texture_missing',
      'warning',
      'textures',
      `${targetName} project has no texture and is not production ready.`,
      {
        fix: 'Create a texture explicitly or omit cube textureId to provision the default texture.',
      },
    );
  }
  validateScene(document, targetName, textureCount, visibleNodeIds, add);
  validateSingleTextureSpace(document, targetName, visibleNodeIds, add);
  for (const [assetId, texture] of Object.entries(document.textures)) {
    if (texture.renderMode !== 'default') {
      addFinding(
        add,
        'format.render_mode_dropped',
        'warning',
        `textures.${assetId}.renderMode`,
        `${targetName} geometry has no ${texture.renderMode} material slot; this texture renders as an ordinary lit surface.`,
        {
          fix: 'Pair the asset with an emissive entity material or glow layer in the runtime.',
          assetIds: [assetId],
        },
      );
    }
    if (texture.source.contentType !== 'image/png') {
      addFinding(
        add,
        'format.texture_type_unsupported',
        'error',
        `textures.${assetId}.source.contentType`,
        `${targetName} resource textures must be PNG files.`,
        { assetIds: [assetId] },
      );
    }
  }
};
