import { compareText } from '@ashfox/internal-contracts';
import { add3 } from '../../math/vec3';
import { inflatedBoxBounds } from '../../model/boxExtent';
import {
  CUBE_FACE_DIRECTIONS,
  type BoneNode,
  type CubeFaceDirection,
  type CubeNode,
  isCanonicalBoneFrame,
  boneTransformMatchesCanonicalFrame,
  type LocatorNode,
  type PlaneNode,
  type ProjectDocument,
  type Vec3,
  canonicalMinecraftRotation,
} from '../../model';
import { cubeGeometryPivot, cubeGeometryRotation, cubeUnrotatedBounds } from '../../model';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import { compileOpaqueCubeFaceOcclusion, type CubeFaceOcclusion } from '../occlusion/cube';
import { canonicalPlaneTextureUvTransform } from '../../model/planeUv';
import { lowerCanonicalPlane } from './plane';
import { computeMinecraftVisibleBounds } from './visibleBounds';

interface VisibleChildren {
  readonly cubes: CubeNode[];
  readonly planes: PlaneNode[];
  readonly locators: LocatorNode[];
}

interface VisibleChildIndex {
  readonly bones: readonly BoneNode[];
  readonly childrenOf: (parentId: string | null) => VisibleChildren;
}

const NO_CHILDREN: VisibleChildren = { cubes: [], planes: [], locators: [] };

const buildVisibleChildIndex = (document: ProjectDocument): VisibleChildIndex => {
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  const bones: BoneNode[] = [];
  const byParent = new Map<string | null, VisibleChildren>();
  for (const node of Object.values(document.scene.nodes)) {
    if (!visibleNodeIds.has(node.id)) continue;
    if (node.kind === 'bone') {
      bones.push(node);
    } else if (node.kind === 'cube' || node.kind === 'plane' || node.kind === 'locator') {
      let children = byParent.get(node.parentId);
      if (!children)
        byParent.set(node.parentId, (children = { cubes: [], planes: [], locators: [] }));
      if (node.kind === 'cube') children.cubes.push(node);
      else if (node.kind === 'plane') children.planes.push(node);
      else children.locators.push(node);
    }
  }
  const byId = (a: { readonly id: string }, b: { readonly id: string }) => compareText(a.id, b.id);
  bones.sort(byId);
  for (const children of byParent.values()) {
    children.cubes.sort(byId);
    children.planes.sort(byId);
    children.locators.sort(byId);
  }
  return { bones, childrenOf: (parentId) => byParent.get(parentId) ?? NO_CHILDREN };
};

interface MinecraftGeometryFaceUv {
  uv: [number, number];
  uv_size: [number, number];
  uv_rotation?: 90 | 180 | 270;
  material_instance?: string;
}

interface MinecraftGeometryCube {
  origin: [number, number, number];
  size: [number, number, number];
  inflate?: number;
  pivot?: [number, number, number];
  rotation?: [number, number, number];
  uv: [number, number] | Partial<Record<CubeFaceDirection, MinecraftGeometryFaceUv>>;
}

interface MinecraftGeometryLocatorTransform {
  offset: [number, number, number];
  rotation: [number, number, number];
  ignore_inherited_scale?: boolean;
}

type MinecraftGeometryLocator = [number, number, number] | MinecraftGeometryLocatorTransform;

interface MinecraftGeometryBone {
  name: string;
  parent?: string;
  pivot?: [number, number, number];
  rotation?: [number, number, number];
  inflate?: number;
  cubes?: MinecraftGeometryCube[];
  locators?: Record<string, MinecraftGeometryLocator>;
}

interface MinecraftGeometryFile {
  format_version: string;
  'minecraft:geometry': Array<{
    description: {
      identifier: string;
      texture_width: number;
      texture_height: number;
      visible_bounds_width?: number;
      visible_bounds_height?: number;
      visible_bounds_offset?: [number, number, number];
    };
    bones: MinecraftGeometryBone[];
  }>;
}

interface MinecraftGeometryCompileOptions {
  formatVersion: string;
  identifier: string;
  visibleBounds?: {
    width: number;
    height: number;
    offset: Vec3;
  };
}

const NO_OCCLUDED_FACES: ReadonlySet<CubeFaceDirection> = new Set();

const negate = (value: number): number => (Math.abs(value) <= 0.000001 ? 0 : -value);

/**
 * Geometry space is the X mirror of canonical space, so a canonical east (+X) face is the
 * Minecraft west face and vice versa; this is the same assignment the box-UV layout makes
 * from uvOffset, so per-face and box-UV cubes agree texel for texel.
 */
const MINECRAFT_FACE_KEY: Readonly<Record<CubeFaceDirection, CubeFaceDirection>> = {
  north: 'north',
  south: 'south',
  east: 'west',
  west: 'east',
  up: 'up',
  down: 'down',
};

const compileFaceUv = (
  cube: CubeNode,
  occluded: ReadonlySet<CubeFaceDirection>,
): Partial<Record<CubeFaceDirection, MinecraftGeometryFaceUv>> => {
  const uv: Partial<Record<CubeFaceDirection, MinecraftGeometryFaceUv>> = {};
  for (const direction of CUBE_FACE_DIRECTIONS) {
    const face = cube.faces[direction];
    if (!face.enabled || !face.uv || occluded.has(direction)) continue;
    const entry: MinecraftGeometryFaceUv = {
      uv: [face.uv[0], face.uv[1]],
      uv_size: [face.uv[2] - face.uv[0], face.uv[3] - face.uv[1]],
      ...(face.rotation ? { uv_rotation: face.rotation } : {}),
      ...(face.materialInstance ? { material_instance: face.materialInstance } : {}),
    };
    uv[MINECRAFT_FACE_KEY[direction]] = entry;
  }
  return uv;
};

const compileCube = (cube: CubeNode, occlusion: CubeFaceOcclusion): MinecraftGeometryCube => {
  const bounds = cubeUnrotatedBounds(cube);
  // Bedrock holds one inflate per cube. Unequal axes become part of the box itself, whose
  // size no longer matches the box UV layout, so its faces are written one by one.
  const [inflate, y, z] = cube.inflate;
  const even = inflate === y && inflate === z;
  const [low, high] = even
    ? [bounds.from, bounds.to]
    : inflatedBoxBounds(bounds.from, bounds.to, cube.inflate);
  const from = add3(low, cube.transform.position);
  const to = add3(high, cube.transform.position);
  const size: [number, number, number] = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const rotation = cubeGeometryRotation(cube);
  const pivot = cubeGeometryPivot(cube);
  const hasRotation = rotation.some((value) => Math.abs(value) > 0.000001);

  return {
    origin: [negate(to[0]), from[1], from[2]],
    size,
    ...(even && inflate ? { inflate } : {}),
    ...(hasRotation
      ? {
          pivot: [
            negate(pivot[0] + cube.transform.position[0]),
            pivot[1] + cube.transform.position[1],
            pivot[2] + cube.transform.position[2],
          ],
          rotation: canonicalMinecraftRotation(rotation),
        }
      : {}),
    uv:
      even && cube.boxUv
        ? [cube.uvOffset?.[0] ?? 0, cube.uvOffset?.[1] ?? 0]
        : compileFaceUv(cube, occlusion.get(cube.id) ?? NO_OCCLUDED_FACES),
  };
};

const compilePlaneUv = (
  plane: PlaneNode,
): Partial<Record<CubeFaceDirection, MinecraftGeometryFaceUv>> => {
  const uv: Partial<Record<CubeFaceDirection, MinecraftGeometryFaceUv>> = {};
  const entries = [
    ['south', plane.faces.front],
    ['north', plane.faces.back],
  ] as const;
  for (const [direction, face] of entries) {
    const transform = canonicalPlaneTextureUvTransform(plane, face);
    if (transform === undefined) continue;
    const { start, end } = transform;
    uv[direction] = {
      uv: [...start],
      uv_size: [end[0] - start[0], end[1] - start[1]],
      ...(transform.rotation === 0
        ? {}
        : {
            uv_rotation: transform.rotation as 90 | 180 | 270,
          }),
      ...(face.materialInstance ? { material_instance: face.materialInstance } : {}),
    };
  }
  return uv;
};

/** Exact target lowering of a canonical plane to one zero-depth element. */
const compilePlane = (plane: PlaneNode): MinecraftGeometryCube => {
  const lowering = lowerCanonicalPlane(plane);
  return {
    origin: lowering.origin,
    size: lowering.size,
    ...(lowering.pivot === undefined ? {} : { pivot: lowering.pivot }),
    ...(lowering.rotation === undefined
      ? {}
      : {
          rotation: lowering.rotation,
        }),
    uv: compilePlaneUv(plane),
  };
};

const compileLocator = (locator: LocatorNode): MinecraftGeometryLocatorTransform => ({
  offset: [
    negate(locator.transform.position[0]),
    locator.transform.position[1],
    locator.transform.position[2],
  ],
  rotation: [...canonicalMinecraftRotation(locator.transform.rotation)],
  ...(locator.ignoreInheritedScale ? { ignore_inherited_scale: true } : {}),
});

const compileCompactLocator = (locator: LocatorNode): MinecraftGeometryLocator => {
  const compiled = compileLocator(locator);
  return compiled.rotation.every((value) => Math.abs(value) <= 0.000001) &&
    !compiled.ignore_inherited_scale
    ? compiled.offset
    : compiled;
};

const factorCubeDefaults = (
  cubes: readonly MinecraftGeometryCube[],
): {
  cubes: MinecraftGeometryCube[];
  inflate?: number;
} => {
  const inflate = cubes[0]?.inflate ?? 0;
  const factorInflate =
    cubes.length > 1 && inflate !== 0 && cubes.every((cube) => (cube.inflate ?? 0) === inflate);
  return {
    cubes: cubes.map((cube) => {
      const compact = { ...cube };
      if (factorInflate) delete compact.inflate;
      return compact;
    }),
    ...(factorInflate ? { inflate } : {}),
  };
};

const compileBoneElements = (
  index: VisibleChildIndex,
  parentId: string | null,
  occlusion: CubeFaceOcclusion,
) => {
  const children = index.childrenOf(parentId);
  return factorCubeDefaults([
    ...children.cubes.map((cube) => compileCube(cube, occlusion)),
    ...children.planes.map(compilePlane),
  ]);
};

const compileBoneTransform = (
  bone: BoneNode,
): Pick<MinecraftGeometryBone, 'pivot' | 'rotation'> => {
  const pivot = bone.transform.pivot;
  const rotation = bone.transform.rotation;
  const hasPivot = pivot.some((value) => Math.abs(value) > 0.000001);
  const hasRotation = rotation.some((value) => Math.abs(value) > 0.000001);
  return {
    ...(hasPivot
      ? {
          pivot: [negate(pivot[0]), pivot[1], pivot[2]] as [number, number, number],
        }
      : {}),
    ...(hasRotation
      ? {
          rotation: canonicalMinecraftRotation(rotation),
        }
      : {}),
  };
};

const compileBone = (
  document: ProjectDocument,
  bone: BoneNode,
  index: VisibleChildIndex,
  occlusion: CubeFaceOcclusion,
): MinecraftGeometryBone => {
  if (
    bone.canonicalFrame !== undefined &&
    (!isCanonicalBoneFrame(bone.canonicalFrame) || !boneTransformMatchesCanonicalFrame(bone))
  ) {
    throw new RangeError(`Bone ${bone.id} has an invalid canonical frame.`);
  }
  const parent = bone.parentId === null ? undefined : document.scene.nodes[bone.parentId];
  const factored = compileBoneElements(index, bone.id, occlusion);
  const locatorEntries = index
    .childrenOf(bone.id)
    .locators.map((locator) => [locator.name, compileCompactLocator(locator)] as const);

  return {
    name: bone.name,
    ...(parent?.kind === 'bone' ? { parent: parent.name } : {}),
    ...compileBoneTransform(bone),
    ...(factored.inflate !== undefined ? { inflate: factored.inflate } : {}),
    ...(factored.cubes.length > 0 ? { cubes: factored.cubes } : {}),
    ...(locatorEntries.length > 0 ? { locators: Object.fromEntries(locatorEntries) } : {}),
  };
};

const createLooseBone = (
  index: VisibleChildIndex,
  occlusion: CubeFaceOcclusion,
): MinecraftGeometryBone | null => {
  const factored = compileBoneElements(index, null, occlusion);
  if (factored.cubes.length === 0) return null;
  return {
    name: 'ashfox_root',
    ...(factored.inflate !== undefined ? { inflate: factored.inflate } : {}),
    cubes: factored.cubes,
  };
};

export const buildMinecraftGeometry = (
  document: ProjectDocument,
  options: MinecraftGeometryCompileOptions,
): MinecraftGeometryFile => {
  const index = buildVisibleChildIndex(document);
  const occlusion = compileOpaqueCubeFaceOcclusion(document, {
    groupLooseCubes: true,
  });
  const bones = index.bones.map((bone) => compileBone(document, bone, index, occlusion));
  const looseBone = createLooseBone(index, occlusion);
  if (looseBone) bones.unshift(looseBone);
  // An explicit profile override wins; otherwise derive from emitted geometry.
  const visibleBounds = options.visibleBounds ?? computeMinecraftVisibleBounds(bones);

  return {
    format_version: options.formatVersion,
    'minecraft:geometry': [
      {
        description: {
          identifier: options.identifier,
          texture_width: document.settings.textureResolution.width,
          texture_height: document.settings.textureResolution.height,
          visible_bounds_width: visibleBounds.width,
          visible_bounds_height: visibleBounds.height,
          visible_bounds_offset: [
            visibleBounds.offset[0],
            visibleBounds.offset[1],
            visibleBounds.offset[2],
          ],
        },
        bones,
      },
    ],
  };
};
