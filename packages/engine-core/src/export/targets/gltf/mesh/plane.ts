import { planeCorner } from '../../../../model/planeCorner';
import type {
  PlaneFaceDirection,
  PlaneNode,
  ProjectDocument,
  TextureAsset,
  Vec3,
} from '../../../../model';
import { canonicalPlaneTextureUvCorners, planeFaceOrder } from '../../../../model/planeUv';
import type { GltfPrimitiveData } from '../contract';
import { insetChartUvs, remapUvsByRect, uvInsetTexelsFor } from '../material/atlasPack';
import { scale3 } from '../../../../math/vec3';
import type { GltfPrimitiveEmitOptions } from './binary';

const faceUvs = (
  plane: PlaneNode,
  texture: TextureAsset | undefined,
  uv: readonly [number, number, number, number] | undefined,
  direction: PlaneFaceDirection,
): readonly number[] | undefined => {
  if (!texture || !uv) return undefined;
  const corners = canonicalPlaneTextureUvCorners(plane, plane.faces[direction], direction);
  if (corners === undefined) return undefined;
  const raw = corners.flatMap(([u, v]) => [u / texture.width, v / texture.height]);
  return insetChartUvs(raw, texture.width, texture.height, uvInsetTexelsFor(texture.sampling));
};

const planeNormal = (plane: PlaneNode, direction: PlaneFaceDirection): Vec3 => {
  const frontNormal: Vec3 = plane.basis.normal;
  if (direction === 'front') return frontNormal;
  return [-frontNormal[0], -frontNormal[1], -frontNormal[2]];
};

const planeMaterial = (
  textureId: string | null,
  options: GltfPrimitiveEmitOptions,
): number | undefined => {
  if (textureId === null) return undefined;
  return (
    options.singleSidedMaterialByTextureId.get(textureId) ??
    options.materialByTextureId.get(textureId)
  );
};

const compilePlaneFace = (
  document: ProjectDocument,
  plane: PlaneNode,
  frontCorners: readonly [Vec3, Vec3, Vec3, Vec3],
  direction: PlaneFaceDirection,
  options: GltfPrimitiveEmitOptions,
): GltfPrimitiveData | null => {
  const face = plane.faces[direction];
  if (!face.enabled) return null;
  const corners = planeFaceOrder(frontCorners, direction);
  const normal = planeNormal(plane, direction);
  const texture = face.textureId === null ? undefined : document.textures[face.textureId];
  const rawUvs = faceUvs(plane, texture, face.uv, direction);
  const uvs =
    face.textureId === null
      ? rawUvs
      : remapUvsByRect(rawUvs, options.uvRectByTextureId?.get(face.textureId));
  const material = planeMaterial(face.textureId, options);
  return {
    positions: corners.flatMap((corner) => scale3(corner, options.unitScale)),
    normals: [normal, normal, normal, normal].flatMap((value) => value),
    ...(uvs ? { uvs } : {}),
    ...(material === undefined ? {} : { material }),
    indices: [0, 1, 2, 0, 2, 3],
  };
};

export const compileGltfPlanePrimitiveData = (
  document: ProjectDocument,
  plane: PlaneNode,
  options: GltfPrimitiveEmitOptions,
): GltfPrimitiveData[] => {
  const frontCorners: readonly [Vec3, Vec3, Vec3, Vec3] = [
    planeCorner(plane, 0, 0),
    planeCorner(plane, 1, 0),
    planeCorner(plane, 1, 1),
    planeCorner(plane, 0, 1),
  ];
  const directions: readonly PlaneFaceDirection[] =
    plane.sidedness === 'double' ? ['front', 'back'] : ['front'];
  return directions.flatMap((direction) => {
    const data = compilePlaneFace(document, plane, frontCorners, direction, options);
    return data === null ? [] : [data];
  });
};
