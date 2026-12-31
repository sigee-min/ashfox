import { compareText } from '@ashfox/internal-contracts';
import { isIdentityPosition, isIdentityRotation, isIdentityScale } from '../../math/vec3';
import {
  CUBE_FACE_DIRECTIONS,
  PLANE_FACE_DIRECTIONS,
  type CubeNode,
  type PlaneNode,
  type ProjectDocument,
  type Vec3,
} from '../../model';
import type { ExportFormatProfile } from '../../model/exportFormat';
import type { FindingSink, InvariantFinding } from '../../validation/contract';
import type { ExportAdaptedDocument } from '../adapter';
import { isMirrorScale } from '../adapter/mirrorBake';
import { javaPlaneBox, lowerJavaPlaneFace } from '../minecraft/javaPlane';

type SceneNode = ProjectDocument['scene']['nodes'][string];
type ActorTargetName = 'Bedrock' | 'GeckoLib 5';
type FindingCode = InvariantFinding['code'];
type FindingExtra = Partial<Pick<InvariantFinding, 'entityIds' | 'assetIds' | 'clipIds' | 'fix'>>;

interface CheckedFace {
  readonly enabled: boolean;
  readonly textureId: string | null;
  readonly uv?: unknown;
  readonly tintIndex?: unknown;
  readonly materialInstance?: string;
}

interface NodeReporter {
  readonly id: string;
  readonly err: (sub: string, message: string, code?: FindingCode, extra?: FindingExtra) => void;
  readonly warn: (sub: string, code: FindingCode, message: string, extra?: FindingExtra) => void;
}

interface ActorState {
  readonly targetName: ActorTargetName;
  readonly textureCount: number;
  readonly boneNames: Map<string, string>;
  readonly locatorNames: Map<string, string>;
  readonly nodesByTexture: Map<string, Set<string>>;
  hasVisibleLooseCube: boolean;
}

const TARGET_DISPLAY_NAME: Record<ExportFormatProfile['id'], 'glTF' | ActorTargetName | null> = {
  'gltf.2': 'glTF',
  'minecraft.bedrock': 'Bedrock',
  'minecraft.java.geckolib5': 'GeckoLib 5',
  'minecraft.java_block': null,
};

/** Display name for targets that support animations (`null` for Java block models). */
export const targetDisplayName = (
  profileId: ExportFormatProfile['id'],
): 'glTF' | ActorTargetName | null => TARGET_DISPLAY_NAME[profileId];

const createNodeReporter = (add: FindingSink, id: string): NodeReporter => {
  const base = `scene.nodes.${id}`;
  const pathOf = (sub: string) => (sub ? `${base}.${sub}` : base);
  return {
    id,
    err: (sub, message, code = 'format.unsupported_data', extra) =>
      add({ code, severity: 'error', path: pathOf(sub), message, entityIds: [id], ...extra }),
    warn: (sub, code, message, extra) =>
      add({ code, severity: 'warning', path: pathOf(sub), message, entityIds: [id], ...extra }),
  };
};

const requireIdentityScale = (node: NodeReporter, scale: Vec3, message: string): void => {
  if (!isIdentityScale(scale)) node.err('transform.scale', message, 'format.unbaked_transform');
};

const requireUnmirroredCube = (
  node: NodeReporter,
  mirror: boolean | undefined,
  targetLabel: string,
): void => {
  if (mirror) {
    node.err('mirror', `${targetLabel} requires mirrored UVs to be baked into explicit face UVs.`);
  }
};

const isAdditiveOrLayered = (mode: string): boolean => mode === 'additive' || mode === 'layered';

const isOutOfJavaBounds = (from: readonly number[], to: readonly number[]): boolean =>
  [...from, ...to].some((v) => v < -16 || v > 32);

const recordFaceTexture = (
  nodesByTexture: Map<string, Set<string>>,
  textureId: string,
  nodeId: string,
): void => {
  const ids = nodesByTexture.get(textureId) ?? new Set<string>();
  ids.add(nodeId);
  nodesByTexture.set(textureId, ids);
};

const validateTextureEntry = (
  assetId: string,
  texture: ExportAdaptedDocument['textures'][string],
  profileId: ExportFormatProfile['id'],
  actorName: ActorTargetName | null,
  add: FindingSink,
): void => {
  const tex = (
    sub: string,
    message: string,
    code: FindingCode = 'format.unsupported_data',
    severity: InvariantFinding['severity'] = 'error',
    fix?: string,
  ) =>
    add({
      code,
      severity,
      path: `textures.${assetId}.${sub}`,
      message,
      ...(fix ? { fix } : {}),
      assetIds: [assetId],
    });
  const { contentType } = texture.source;
  const isPng = contentType === 'image/png';
  if (profileId === 'gltf.2') {
    if (!isPng && contentType !== 'image/jpeg') {
      tex(
        'source.contentType',
        'Core glTF 2.0 export supports PNG and JPEG textures.',
        'format.texture_type_unsupported',
      );
    }
    if (isAdditiveOrLayered(texture.renderMode)) {
      tex('renderMode', `glTF core cannot preserve the ${texture.renderMode} ashfox render mode.`);
    }
    if (texture.colorSpace !== 'srgb') {
      tex('colorSpace', 'glTF base-color and emissive texture export requires sRGB texture data.');
    }
    return;
  }
  if (!isPng) {
    tex(
      'source.contentType',
      actorName
        ? `${actorName} resource textures must be PNG files.`
        : 'Java resource-pack textures must be PNG files.',
      'format.texture_type_unsupported',
    );
  }
  if (actorName && texture.renderMode !== 'default') {
    tex(
      'renderMode',
      `${actorName} geometry has no ${texture.renderMode} material slot; this texture renders as an ordinary lit surface.`,
      'format.render_mode_dropped',
      'warning',
      'Pair the asset with an emissive entity material or glow layer in the runtime.',
    );
  } else if (!actorName && isAdditiveOrLayered(texture.renderMode)) {
    tex(
      'renderMode',
      `Java block models cannot preserve the ${texture.renderMode} render mode; this texture renders as an ordinary lit surface.`,
      'format.render_mode_dropped',
      'warning',
    );
  }
};

const validateTargetTextures = (
  document: ExportAdaptedDocument,
  profileId: ExportFormatProfile['id'],
  actorName: ActorTargetName | null,
  add: FindingSink,
): void => {
  const entries = Object.entries(document.textures);
  if (actorName && entries.length === 0) {
    add({
      code: 'format.texture_missing',
      severity: 'warning',
      path: 'textures',
      message: `${actorName} project has no texture and is not production ready.`,
      fix: 'Create a texture explicitly or omit cube textureId to provision the default texture.',
    });
  }
  for (const [assetId, texture] of entries) {
    validateTextureEntry(assetId, texture, profileId, actorName, add);
  }
};

const validateGltfFaces = <D extends string>(
  r: NodeReporter,
  faces: Readonly<Record<D, CheckedFace>>,
  directions: readonly D[],
  isPlane: boolean,
): void => {
  for (const direction of directions) {
    const face = faces[direction];
    if (!face.enabled) continue;
    if (face.textureId !== null && !face.uv) {
      r.err(
        `faces.${direction}.uv`,
        `Textured glTF ${isPlane ? 'plane' : 'cube'} faces require explicit UV rectangles.`,
        'format.uv_missing',
        { assetIds: [face.textureId] },
      );
    }
    const badMat =
      face.materialInstance !== undefined && (!isPlane || face.materialInstance !== 'cutout');
    if (face.tintIndex !== undefined || badMat) {
      const message = !isPlane
        ? 'glTF cannot preserve Minecraft tint indices or material-instance names.'
        : face.tintIndex !== undefined
          ? 'glTF cannot preserve Minecraft plane tint indices.'
          : 'glTF only maps the canonical cutout material instance to alpha MASK.';
      r.err(`faces.${direction}`, message);
    }
  }
};

const validateGltfNode = (r: NodeReporter, node: SceneNode): void => {
  if (node.kind === 'cube') {
    requireUnmirroredCube(r, node.mirror, 'glTF cube export');
    if (
      node.rescale ||
      node.shade === false ||
      (node.lightEmission !== undefined && node.lightEmission !== 0)
    ) {
      r.err(
        '',
        'glTF cannot preserve Java rescale, disabled shading, or per-cube light emission hints.',
      );
    }
    validateGltfFaces(r, node.faces, CUBE_FACE_DIRECTIONS, false);
  } else if (node.kind === 'plane') {
    validateGltfFaces(r, node.faces, PLANE_FACE_DIRECTIONS, true);
  } else if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
    validateGltfFaces(r, node.faces, CUBE_FACE_DIRECTIONS, false);
  }
};

const validateJavaFaces = <D extends string>(
  r: NodeReporter,
  faces: Readonly<Record<D, CheckedFace>>,
  directions: readonly D[],
  faceLabel: string,
): void => {
  for (const direction of directions) {
    const face = faces[direction];
    if (!face.enabled) continue;
    if (face.textureId === null) {
      r.err(
        `faces.${direction}.textureId`,
        `Enabled ${faceLabel} require a texture.`,
        'format.texture_binding_missing',
      );
    }
    if (!face.uv) {
      r.err(
        `faces.${direction}.uv`,
        `Enabled ${faceLabel} require an explicit UV rectangle.`,
        'format.uv_missing',
      );
    }
  }
};

const validateJavaCube = (r: NodeReporter, node: CubeNode): void => {
  if (node.geometryMode !== 'axis-box') {
    r.err('geometryMode', 'Minecraft Java block output does not support oriented entity boxes.');
    return;
  }
  requireIdentityScale(
    r,
    node.transform.scale,
    'Java block export requires cube scale to be baked into bounds.',
  );
  requireUnmirroredCube(r, node.mirror, 'Java block export');
  const from = node.bounds.from.map((v, i) => v + node.transform.position[i]! - node.inflate[i]!);
  const to = node.bounds.to.map((v, i) => v + node.transform.position[i]! + node.inflate[i]!);
  if (from.some((v, i) => v > to[i]!)) {
    r.err(
      'inflate',
      'Java element bounds become reversed after applying inflate.',
      'cube.invalid_bounds',
    );
  }
  if (isOutOfJavaBounds(from, to)) {
    r.err(
      'bounds',
      'Java block element coordinates must remain between -16 and 32 after inflate.',
      'format.coordinate_overflow',
    );
  }
  validateJavaFaces(r, node.faces, CUBE_FACE_DIRECTIONS, 'Java faces');
};

const validateJavaPlane = (r: NodeReporter, node: PlaneNode): void => {
  requireIdentityScale(
    r,
    node.transform.scale,
    'Java block export requires plane scale to be baked into size.',
  );
  const box = javaPlaneBox(node);
  if (isOutOfJavaBounds(box.from, box.to)) {
    r.err(
      'size',
      'Java block plane coordinates must remain between -16 and 32.',
      'format.coordinate_overflow',
    );
  }
  for (const side of PLANE_FACE_DIRECTIONS) {
    try {
      lowerJavaPlaneFace(node, box, side);
    } catch (error) {
      r.err(`faces.${side}`, error instanceof Error ? error.message : String(error));
    }
  }
  validateJavaFaces(r, node.faces, PLANE_FACE_DIRECTIONS, 'Java plane faces');
};

const validateJavaNode = (r: NodeReporter, node: SceneNode): void => {
  if (node.kind === 'locator') return;
  if (node.kind === 'bone') {
    if (
      !isIdentityPosition(node.transform.position) ||
      !isIdentityRotation(node.transform.rotation) ||
      !isIdentityScale(node.transform.scale)
    ) {
      r.err(
        'transform',
        'Java block export requires bone transforms to be baked into cubes.',
        'format.unbaked_transform',
      );
    }
  } else if (node.kind === 'cube') validateJavaCube(r, node);
  else if (node.kind === 'plane') validateJavaPlane(r, node);
  else {
    r.err(
      '',
      `Java block export cannot represent ${node.kind} primitives; only cube and plane nodes are supported.`,
    );
  }
};

const validateActorCube = (r: NodeReporter, node: CubeNode, state: ActorState): void => {
  const { targetName } = state;
  requireIdentityScale(
    r,
    node.transform.scale,
    `${targetName} cube scale must be baked into bounds.`,
  );
  if (node.boxUv && !node.uvOffset) {
    r.err('uvOffset', `${targetName} box-UV cubes require uvOffset.`, 'format.uv_missing');
  }
  requireUnmirroredCube(r, node.mirror, `${targetName} cube export`);
  let textured = false;
  for (const direction of CUBE_FACE_DIRECTIONS) {
    const face = node.faces[direction];
    if (face.enabled && face.textureId !== null) {
      textured = true;
      recordFaceTexture(state.nodesByTexture, face.textureId, r.id);
    }
    if (node.boxUv && (!face.enabled || (face.rotation ?? 0) !== 0)) {
      r.err(
        `faces.${direction}`,
        `${targetName} box-UV cubes cannot disable or rotate the ${direction} face; use per-face UVs.`,
      );
    }
    if (!node.boxUv && face.enabled && !face.uv) {
      r.err(
        `faces.${direction}.uv`,
        `Enabled ${targetName} per-face UVs require an explicit rectangle.`,
        'format.uv_missing',
      );
    }
  }
  if (state.textureCount > 0 && !textured) {
    r.warn(
      'faces',
      'format.texture_missing',
      `${targetName} cube "${node.name}" has no texture and will export without visible surface art.`,
      { fix: 'Author a texture and bind it to the enabled cube faces.' },
    );
  }
};

const validateActorPlane = (r: NodeReporter, node: PlaneNode, state: ActorState): void => {
  const { targetName } = state;
  requireIdentityScale(
    r,
    node.transform.scale,
    `${targetName} plane scale must be baked into size.`,
  );
  let textured = false;
  const canonical = node.tags?.includes('canonical-presentation') === true;
  for (const direction of PLANE_FACE_DIRECTIONS) {
    const face = node.faces[direction];
    if (!face.enabled) continue;
    if (!face.uv) {
      r.err(
        `faces.${direction}.uv`,
        `Enabled ${targetName} plane faces require an explicit UV rectangle.`,
        'format.uv_missing',
      );
    }
    if (face.textureId !== null) {
      textured = true;
      recordFaceTexture(state.nodesByTexture, face.textureId, r.id);
    }
    if (canonical && face.materialInstance !== 'cutout') {
      r.err(
        `faces.${direction}.materialInstance`,
        `${targetName} canonical alpha planes require the cutout material instance.`,
      );
    }
  }
  if (state.textureCount > 0 && !textured) {
    r.warn('faces', 'format.texture_missing', `${targetName} plane "${node.name}" has no texture.`);
  }
};

const validateActorNamedNode = (
  r: NodeReporter,
  node: Extract<SceneNode, { kind: 'bone' | 'locator' }>,
  targetName: ActorTargetName,
  seenNames: Map<string, string>,
): void => {
  const existing = seenNames.get(node.name);
  if (existing) {
    r.err(
      'name',
      `${targetName} ${node.kind} name "${node.name}" is duplicated.`,
      'format.invalid_identifier',
      { entityIds: [existing, r.id] },
    );
  }
  seenNames.set(node.name, r.id);
  if (node.kind === 'locator') {
    if (node.parentId === null) {
      r.err('parentId', `${targetName} locators must be parented to a bone.`);
    }
    requireIdentityScale(r, node.transform.scale, `${targetName} locators cannot carry scale.`);
    return;
  }
  if (!isIdentityPosition(node.transform.position) || !isIdentityScale(node.transform.scale)) {
    const mirrored =
      isIdentityPosition(node.transform.position) && isMirrorScale(node.transform.scale);
    r.err(
      'transform',
      mirrored
        ? `${targetName} cannot fold this left-handed (mirrored) bone frame into its descendants: they hold planes, oriented cubes, custom primitives or entity-space rotation channels. Mount that geometry through a right-handed socket.`
        : `${targetName} bone position and scale must be baked; pivot and rotation remain supported.`,
      'format.unbaked_transform',
    );
  }
};

const validateActorNode = (r: NodeReporter, node: SceneNode, state: ActorState): void => {
  if (node.kind === 'bone') validateActorNamedNode(r, node, state.targetName, state.boneNames);
  else if (node.kind === 'locator') {
    validateActorNamedNode(r, node, state.targetName, state.locatorNames);
  } else if (node.kind === 'cube') validateActorCube(r, node, state);
  else if (node.kind === 'plane') validateActorPlane(r, node, state);
  else {
    r.err(
      '',
      `${state.targetName} cannot export ${node.kind} primitives; only cube and plane nodes are supported.`,
    );
  }
};

const finalizeActorProfile = (state: ActorState, add: FindingSink): void => {
  const syntheticCollision = state.boneNames.get('ashfox_root');
  if (state.hasVisibleLooseCube && syntheticCollision) {
    add({
      code: 'format.invalid_identifier',
      severity: 'error',
      path: `scene.nodes.${syntheticCollision}.name`,
      message: `${state.targetName} reserves bone name "ashfox_root" when visible root cubes exist.`,
      entityIds: [syntheticCollision],
    });
  }
  if (state.nodesByTexture.size > 1) {
    const textureIds = [...state.nodesByTexture.keys()].sort(compareText);
    add({
      code: 'format.unsupported_data',
      severity: 'error',
      path: 'scene.nodes',
      message: `${state.targetName} geometry has one UV space bound to one texture, but visible faces sample ${textureIds.length} textures (${textureIds.join(', ')}).`,
      assetIds: textureIds,
      entityIds: [...new Set(textureIds.flatMap((id) => [...state.nodesByTexture.get(id)!]))].sort(
        compareText,
      ),
      fix: 'Pack the surfaces into one texture atlas for Minecraft actor targets.',
    });
  }
};

/** Single authority for export target profile validation (glTF, Java block, Bedrock, GeckoLib 5). */
export const validateTargetProfile = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const profileId = document.formatProfile.id;
  const display = targetDisplayName(profileId);
  const actorName = display === 'Bedrock' || display === 'GeckoLib 5' ? display : null;
  validateTargetTextures(document, profileId, actorName, add);

  const actorState: ActorState | null = actorName
    ? {
        targetName: actorName,
        textureCount: Object.keys(document.textures).length,
        boneNames: new Map(),
        locatorNames: new Map(),
        nodesByTexture: new Map(),
        hasVisibleLooseCube: false,
      }
    : null;

  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if (actorState && node.kind === 'cube' && node.visible && node.parentId === null) {
      actorState.hasVisibleLooseCube = true;
    }
    if (!visibleNodeIds.has(nodeId)) continue;
    const reporter = createNodeReporter(add, nodeId);
    if (actorState) validateActorNode(reporter, node, actorState);
    else if (profileId === 'gltf.2') validateGltfNode(reporter, node);
    else validateJavaNode(reporter, node);
  }

  if (actorState) finalizeActorProfile(actorState, add);
};
