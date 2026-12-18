import {
  CUBE_FACE_DIRECTIONS,
  type CubeFace,
  type CubeFaceDirection,
  type CubeFaces,
  type CubeNode,
  type ProjectDocument,
  type SceneNode,
} from '../../model';
import { cubeUnrotatedBounds } from '../../model';
import { INFLATED_BOX_MESSAGE, isInflatedBoxValid } from '../../model/boxExtent';
import { EPSILON, isFiniteNumber, isNonEmptyString, validateVec } from '../shared/value';
import type { FindingSink, InvariantFinding } from '../contract';
import { validateOrientedCubeAuthority } from './orientedCube';

const FACE_ROTATIONS = [0, 90, 180, 270] as const;
const CUBE_FACE_DIRECTION_SET = new Set<string>(CUBE_FACE_DIRECTIONS);

type Texture = ProjectDocument['textures'][string];
type FaceKind = 'cube' | 'plane';

const faceIssue = (
  kind: FaceKind,
  node: SceneNode,
  path: string,
  message: string,
): InvariantFinding => ({
  code: `${kind}.invalid_face`,
  severity: 'error',
  message,
  path,
  entityIds: [node.id],
});

export const validateBoxBoundsAndInflate = (
  nodeId: string,
  bounds: { readonly from: readonly number[]; readonly to: readonly number[] },
  inflate: number,
  boundsPath: string,
  inflatePath: string,
  invalidBoundsMessage: string,
  nonFiniteInflateMessage: string,
  add: FindingSink,
): void => {
  const inflateFinite = isFiniteNumber(inflate);
  if (!inflateFinite) {
    add({
      code: 'value.not_finite',
      severity: 'error',
      message: nonFiniteInflateMessage,
      path: inflatePath,
      entityIds: [nodeId],
    });
  }
  const positiveAxes = bounds.from.reduce(
    (count, from, index) => count + (bounds.to[index]! - from > EPSILON ? 1 : 0),
    0,
  );
  const reversedAxis = bounds.from.some((from, index) => bounds.to[index]! < from);
  if (reversedAxis || positiveAxes < 2) {
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: invalidBoundsMessage,
      path: boundsPath,
      entityIds: [nodeId],
    });
  } else if (inflateFinite) {
    const extent = bounds.from.map((from, index) => bounds.to[index]! - from);
    if (!isInflatedBoxValid(extent, inflate)) {
      add({
        code: 'cube.invalid_inflate',
        severity: 'error',
        message: INFLATED_BOX_MESSAGE,
        path: inflatePath,
        entityIds: [nodeId],
      });
    }
  }
};

const validateCubeBounds = (cube: CubeNode, path: string, add: FindingSink): void => {
  const bounds = cubeUnrotatedBounds(cube);
  const axisBox = cube.geometryMode === 'axis-box';
  const boundsPath = axisBox ? `${path}.bounds` : `${path}.orientedBox`;
  validateVec(
    bounds.from,
    3,
    axisBox ? `${boundsPath}.from` : `${boundsPath}.unrotatedFrom`,
    add,
    cube.id,
  );
  validateVec(
    bounds.to,
    3,
    axisBox ? `${boundsPath}.to` : `${boundsPath}.unrotatedTo`,
    add,
    cube.id,
  );
  if (cube.geometryMode === 'oriented-box') validateOrientedCubeAuthority(cube, path, add);
  validateBoxBoundsAndInflate(
    cube.id,
    bounds,
    cube.inflate,
    boundsPath,
    `${path}.inflate`,
    'Cube bounds must not be reversed and must span at least two axes.',
    'Cube inflate must be finite.',
    add,
  );
};

const validateFaceTextureId = (
  face: CubeFace,
  node: SceneNode,
  document: ProjectDocument,
  facePath: string,
  kind: FaceKind,
  add: FindingSink,
): void => {
  if (face.textureId === null) return;
  if (!isNonEmptyString(face.textureId)) {
    add(
      faceIssue(
        kind,
        node,
        `${facePath}.textureId`,
        `${kind === 'plane' ? 'Plane' : 'Face'} textureId must be a non-empty asset ID or null.`,
      ),
    );
  } else if (face.enabled && !document.textures[face.textureId]) {
    add({
      code: `${kind}.texture_missing`,
      severity: 'error',
      message: `${kind === 'plane' ? 'Plane face' : 'Face'} references missing texture "${face.textureId}".`,
      path: `${facePath}.textureId`,
      entityIds: [node.id],
      assetIds: [face.textureId],
    });
  }
};

export const validateFaceRecord = (
  face: CubeFace | undefined,
  direction: string,
  node: SceneNode,
  document: ProjectDocument,
  path: string,
  kind: FaceKind,
  add: FindingSink,
  hooks: {
    readonly validateEnabled: (face: CubeFace, facePath: string) => void;
    readonly validateExtras?: (face: CubeFace, facePath: string) => void;
    readonly validateAfterTexture?: (face: CubeFace, facePath: string) => void;
  },
): void => {
  const facePath = `${path}.faces.${direction}`;
  if (!face) {
    add(
      faceIssue(
        kind,
        node,
        facePath,
        `${kind === 'plane' ? 'Plane' : 'Node'} is missing its ${direction} face record.`,
      ),
    );
    return;
  }
  hooks.validateEnabled(face, facePath);
  if (face.uv) validateVec(face.uv, 4, `${facePath}.uv`, add, node.id);
  if (
    face.rotation !== undefined &&
    !FACE_ROTATIONS.some((rotation) => rotation === face.rotation)
  ) {
    add(
      faceIssue(
        kind,
        node,
        `${facePath}.rotation`,
        `${kind === 'plane' ? 'Plane face' : 'Face'} rotation must be 0, 90, 180, or 270 degrees.`,
      ),
    );
  }
  hooks.validateExtras?.(face, facePath);
  validateFaceTextureId(face, node, document, facePath, kind, add);
  hooks.validateAfterTexture?.(face, facePath);
};

const isUvOutsideTexture = (uv: unknown, texture: Texture): boolean =>
  !Array.isArray(uv) ||
  uv.length !== 4 ||
  uv[0] < 0 ||
  uv[0] > texture.width ||
  uv[2] < 0 ||
  uv[2] > texture.width ||
  uv[1] < 0 ||
  uv[1] > texture.height ||
  uv[3] < 0 ||
  uv[3] > texture.height;

const validateCubeFaceExtras = (
  face: CubeFace,
  node: SceneNode,
  facePath: string,
  add: FindingSink,
): void => {
  if (face.cullFace !== undefined && !CUBE_FACE_DIRECTION_SET.has(face.cullFace)) {
    add(
      faceIssue(
        'cube',
        node,
        `${facePath}.cullFace`,
        'Face cullFace must be a canonical cube direction.',
      ),
    );
  }
  if (face.tintIndex !== undefined && (!Number.isInteger(face.tintIndex) || face.tintIndex < 0)) {
    add(
      faceIssue(
        'cube',
        node,
        `${facePath}.tintIndex`,
        'Face tintIndex must be a non-negative integer.',
      ),
    );
  }
  if (face.materialInstance !== undefined && !isNonEmptyString(face.materialInstance)) {
    add(
      faceIssue(
        'cube',
        node,
        `${facePath}.materialInstance`,
        'Face materialInstance must be a non-empty string.',
      ),
    );
  }
};

const validateFaceUvCanvas = (
  face: CubeFace,
  node: SceneNode,
  document: ProjectDocument,
  facePath: string,
  add: FindingSink,
): void => {
  const faceTexture =
    typeof face.textureId === 'string' ? document.textures[face.textureId] : undefined;
  if (!face.enabled || !faceTexture || !face.uv || !isUvOutsideTexture(face.uv, faceTexture)) {
    return;
  }
  add({
    code: 'cube.invalid_face',
    severity: 'error',
    message: 'Preserved face UV endpoints must stay inside the texture canvas.',
    path: `${facePath}.uv`,
    entityIds: [node.id],
    assetIds: [faceTexture.id],
  });
};

export const validateBoxFaces = (
  faces: CubeFaces,
  node: SceneNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  const faceRecord = faces as Partial<Record<CubeFaceDirection, CubeFace>>;
  for (const direction of CUBE_FACE_DIRECTIONS) {
    validateFaceRecord(faceRecord[direction], direction, node, document, path, 'cube', add, {
      validateEnabled: (face, facePath) => {
        if (typeof face.enabled !== 'boolean') {
          add(faceIssue('cube', node, `${facePath}.enabled`, 'Face enabled must be a boolean.'));
        }
      },
      validateExtras: (face, facePath) => validateCubeFaceExtras(face, node, facePath, add),
      validateAfterTexture: (face, facePath) =>
        validateFaceUvCanvas(face, node, document, facePath, add),
    });
  }
};

export const validateCube = (
  cube: CubeNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  validateCubeBounds(cube, path, add);
  validateBoxFaces(cube.faces, cube, document, path, add);
  if (
    cube.lightEmission !== undefined &&
    (!Number.isInteger(cube.lightEmission) || cube.lightEmission < 0 || cube.lightEmission > 15)
  ) {
    add(
      faceIssue(
        'cube',
        cube,
        `${path}.lightEmission`,
        'Cube lightEmission must be an integer between 0 and 15.',
      ),
    );
  }
};
