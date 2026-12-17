import { compareText } from '@ashfox/internal-contracts';
import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS, type ProjectDocument } from '../../model';
import type { ExportAdaptedDocument } from '../adapter';
import { isMirrorScale } from '../adapter/mirrorBake';
import { isIdentityPosition, isIdentityScale } from '../../math/vec3';
import type { FindingSink } from '../../validation/contract';

type ActorProfile = Extract<
  ExportAdaptedDocument['formatProfile'],
  { id: 'minecraft.bedrock' | 'minecraft.java.geckolib5' }
>;

type ActorCube = Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>;

const targetNameFor = (profile: ActorProfile): 'Bedrock' | 'GeckoLib 5' =>
  profile.id === 'minecraft.bedrock' ? 'Bedrock' : 'GeckoLib 5';

const validateActorCubeUv = (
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
  for (const direction of CUBE_FACE_DIRECTIONS) {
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
  add({
    code: 'format.unsupported_data',
    severity: 'error',
    message: `${targetName} geometry has one UV space bound to one texture, but visible faces sample ${textureIds.length} textures (${textureIds.join(', ')}).`,
    path: 'scene.nodes',
    assetIds: textureIds,
    entityIds: [...new Set(textureIds.flatMap((id) => [...nodesByTexture.get(id)!]))].sort(
      compareText,
    ),
    fix: 'Pack the surfaces into one texture atlas for Minecraft actor targets.',
  });
};

const validateActorCube = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'cube' }>,
  nodeId: string,
  path: string,
  targetName: string,
  textureCount: number,
  add: FindingSink,
): void => {
  if (!isIdentityScale(node.transform.scale)) {
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: `${targetName} cube scale must be baked into bounds.`,
      path: `${path}.transform.scale`,
      entityIds: [nodeId],
    });
  }
  validateActorCubeUv(node, nodeId, path, targetName, add);
  const hasTexturedFace = CUBE_FACE_DIRECTIONS.some((direction) => {
    const face = node.faces[direction];
    return face.enabled && face.textureId !== null;
  });
  if (textureCount > 0 && !hasTexturedFace) {
    add({
      code: 'format.texture_missing',
      severity: 'warning',
      message: `${targetName} cube "${node.name}" has no texture and will export without visible surface art.`,
      path: `${path}.faces`,
      entityIds: [nodeId],
      fix: 'Author a texture and bind it to the enabled cube faces.',
    });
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
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: `${targetName} plane scale must be baked into size.`,
      path: `${path}.transform.scale`,
      entityIds: [nodeId],
    });
  }
  let textured = false;
  for (const direction of PLANE_FACE_DIRECTIONS) {
    const face = node.faces[direction];
    if (!face.enabled) continue;
    if (!face.uv)
      add({
        code: 'format.uv_missing',
        severity: 'error',
        message: `Enabled ${targetName} plane faces require an explicit UV rectangle.`,
        path: `${path}.faces.${direction}.uv`,
        entityIds: [nodeId],
      });
    if (face.textureId !== null) textured = true;
    if (
      node.tags?.includes('canonical-presentation') === true &&
      face.materialInstance !== 'cutout'
    ) {
      add({
        code: 'format.unsupported_data',
        severity: 'error',
        message: `${targetName} canonical alpha planes require the cutout material instance.`,
        path: `${path}.faces.${direction}.materialInstance`,
        entityIds: [nodeId],
      });
    }
  }
  if (textureCount > 0 && !textured)
    add({
      code: 'format.texture_missing',
      severity: 'warning',
      message: `${targetName} plane "${node.name}" has no texture.`,
      path: `${path}.faces`,
      entityIds: [nodeId],
    });
};

const validateActorBone = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'bone' }>,
  nodeId: string,
  path: string,
  targetName: string,
  boneNames: Map<string, string>,
  add: FindingSink,
): void => {
  const existing = boneNames.get(node.name);
  if (existing) {
    add({
      code: 'format.invalid_identifier',
      severity: 'error',
      message: `${targetName} bone name "${node.name}" is duplicated.`,
      path: `${path}.name`,
      entityIds: [existing, nodeId],
    });
  }
  boneNames.set(node.name, nodeId);
  const mirrored =
    isIdentityPosition(node.transform.position) && isMirrorScale(node.transform.scale);
  if (!isIdentityPosition(node.transform.position) || !isIdentityScale(node.transform.scale)) {
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: mirrored
        ? `${targetName} cannot fold this left-handed (mirrored) bone frame into its descendants: they hold planes, oriented cubes, custom primitives or entity-space rotation channels. Mount that geometry through a right-handed socket.`
        : `${targetName} bone position and scale must be baked; pivot and rotation remain supported.`,
      path: `${path}.transform`,
      entityIds: [nodeId],
    });
  }
};

const validateActorLocator = (
  node: Extract<ProjectDocument['scene']['nodes'][string], { kind: 'locator' }>,
  nodeId: string,
  path: string,
  targetName: string,
  locatorNames: Map<string, string>,
  add: FindingSink,
): void => {
  const existing = locatorNames.get(node.name);
  if (existing) {
    add({
      code: 'format.invalid_identifier',
      severity: 'error',
      message: `${targetName} locator name "${node.name}" is duplicated.`,
      path: `${path}.name`,
      entityIds: [existing, nodeId],
    });
  }
  locatorNames.set(node.name, nodeId);
  if (node.parentId === null) {
    add({
      code: 'format.unsupported_data',
      severity: 'error',
      message: `${targetName} locators must be parented to a bone.`,
      path: `${path}.parentId`,
      entityIds: [nodeId],
    });
  }
  if (!isIdentityScale(node.transform.scale)) {
    add({
      code: 'format.unbaked_transform',
      severity: 'error',
      message: `${targetName} locators cannot carry scale.`,
      path: `${path}.transform.scale`,
      entityIds: [nodeId],
    });
  }
};

const validateScene = (
  document: ExportAdaptedDocument,
  profile: ActorProfile,
  textureCount: number,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const targetName = targetNameFor(profile);
  const boneNames = new Map<string, string>();
  const locatorNames = new Map<string, string>();
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    const path = `scene.nodes.${nodeId}`;
    if (!visibleNodeIds.has(nodeId)) continue;
    if (node.kind === 'bone') {
      validateActorBone(node, nodeId, path, targetName, boneNames, add);
      continue;
    }
    if (node.kind === 'locator') {
      validateActorLocator(node, nodeId, path, targetName, locatorNames, add);
      continue;
    }
    if (node.kind === 'plane') {
      validateActorPlane(node, nodeId, path, targetName, textureCount, add);
      continue;
    }
    if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
      add({
        code: 'format.unsupported_data',
        severity: 'error',
        message: `${targetName} cannot export ${node.kind} primitives; only cube and plane nodes are supported.`,
        path,
        entityIds: [nodeId],
      });
      continue;
    }
    validateActorCube(node, nodeId, path, targetName, textureCount, add);
  }

  const hasVisibleLooseCube = Object.values(document.scene.nodes).some(
    (node) => node.kind === 'cube' && node.visible && node.parentId === null,
  );
  const syntheticCollision = boneNames.get('ashfox_root');
  if (hasVisibleLooseCube && syntheticCollision) {
    add({
      code: 'format.invalid_identifier',
      severity: 'error',
      message: `${targetName} reserves bone name "ashfox_root" when visible root cubes exist.`,
      path: `scene.nodes.${syntheticCollision}.name`,
      entityIds: [syntheticCollision],
    });
  }
};

/** Actor geometry has no material slot, so any non-default render mode is diagnosed. */
const validateRenderMode = (
  assetId: string,
  renderMode: ExportAdaptedDocument['textures'][string]['renderMode'],
  targetName: string,
  add: FindingSink,
): void => {
  if (renderMode === 'default') return;
  add({
    code: 'format.render_mode_dropped',
    severity: 'warning',
    message: `${targetName} geometry has no ${renderMode} material slot; this texture renders as an ordinary lit surface.`,
    path: `textures.${assetId}.renderMode`,
    fix: 'Pair the asset with an emissive entity material or glow layer in the runtime.',
    assetIds: [assetId],
  });
};

const validateTextures = (
  document: ExportAdaptedDocument,
  profile: ActorProfile,
  add: FindingSink,
): void => {
  const targetName = targetNameFor(profile);
  for (const [assetId, texture] of Object.entries(document.textures)) {
    validateRenderMode(assetId, texture.renderMode, targetName, add);
    if (texture.source.contentType !== 'image/png') {
      add({
        code: 'format.texture_type_unsupported',
        severity: 'error',
        message: `${targetName} resource textures must be PNG files.`,
        path: `textures.${assetId}.source.contentType`,
        assetIds: [assetId],
      });
    }
  }
};

const validateAnimationChannels = (
  document: ExportAdaptedDocument,
  profile: ActorProfile,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const targetName = targetNameFor(profile);
  for (const [clipId, clip] of Object.entries(document.animations)) {
    const clipPath = `animations.${clipId}`;
    const targetProperties = new Map<string, string>();
    for (const [channelId, channel] of Object.entries(clip.channels)) {
      const channelPath = `${clipPath}.channels.${channelId}`;
      const target = document.scene.nodes[channel.targetNodeId];
      if (target && !visibleNodeIds.has(channel.targetNodeId)) {
        continue;
      }
      if (target && target.kind !== 'bone') {
        add({
          code: 'format.unsupported_data',
          severity: 'error',
          message: `${targetName} transform channels may only target bones.`,
          path: `${channelPath}.targetNodeId`,
          entityIds: [channel.targetNodeId],
          clipIds: [clipId],
        });
      }
      const targetProperty = `${channel.targetNodeId}:${channel.property}`;
      const existingChannel = targetProperties.get(targetProperty);
      if (existingChannel) {
        add({
          code: 'animation.channel_duplicate',
          severity: 'error',
          message: `${targetName} allows one ${channel.property} channel per bone and clip.`,
          path: channelPath,
          clipIds: [clipId],
        });
      }
      targetProperties.set(targetProperty, channelId);
    }
  }
};

export const validateMinecraftActorProfile = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const profile = document.formatProfile;
  if (profile.id !== 'minecraft.bedrock' && profile.id !== 'minecraft.java.geckolib5') {
    return;
  }
  const textureCount = Object.keys(document.textures).length;
  if (textureCount === 0) {
    const targetName = targetNameFor(profile);
    add({
      code: 'format.texture_missing',
      severity: 'warning',
      message: `${targetName} project has no texture and is not production ready.`,
      path: 'textures',
      fix: 'Create a texture explicitly or omit cube textureId to provision the default texture.',
    });
  }
  validateScene(document, profile, textureCount, visibleNodeIds, add);
  validateSingleTextureSpace(document, targetNameFor(profile), visibleNodeIds, add);
  validateTextures(document, profile, add);
  validateAnimationChannels(document, profile, visibleNodeIds, add);
};
