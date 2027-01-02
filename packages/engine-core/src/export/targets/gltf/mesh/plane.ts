import { emitRankedSprigs } from '../../../../compiler/structure/mesh/sprigLod';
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
import type { GltfGeometryOptions } from './binary';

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
  options: GltfGeometryOptions,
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
  options: GltfGeometryOptions,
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

// The authored frame sets the cell centre and axes. A free crown has one
// incident leaf at each corner and no occluders outside its own sprigs.
function leafCrown(plane: PlaneNode, frame: GltfPrimitiveData, tier = 0): GltfPrimitiveData {
  const positions: number[] = [],
    normals: number[] = [],
    colors: number[] = [],
    uvs: number[] = [],
    indices: number[] = [];
  const { positions: p, uvs: uv } = frame;
  if (!uv) throw new Error('A leaf cluster requires a texture chart.');
  const { uAxis, vAxis, normal } = plane.basis;
  const width = Math.hypot(p[3]! - p[0]!, p[4]! - p[1]!, p[5]! - p[2]!);
  const levels = emitRankedSprigs(
    [0, 0, 0],
    0,
    (x, y, z) => (x === 0 && y === 0 && z === 0 ? { depth: 0 } : undefined),
    0,
    63,
    (x, y, z, n, u, v, light) => {
      for (let i = 0; i < 3; i++) {
        positions.push(
          (p[i]! + p[6 + i]!) * 0.5 +
            x * (p[3 + i]! - p[i]!) +
            y * (p[9 + i]! - p[i]!) +
            z * normal[i]! * width,
        );
        normals.push(uAxis[i]! * n[0] + vAxis[i]! * n[1] + normal[i]! * n[2]);
        colors.push(light);
      }
      for (let i = 0; i < 2; i++)
        uvs.push(uv[i]! + u * (uv[2 + i]! - uv[i]!) + (1 - v) * (uv[6 + i]! - uv[i]!));
    },
    () => {
      const i = positions.length / 3 - 4;
      indices.push(i, i + 1, i + 2, i, i + 2, i + 3);
      if (plane.sidedness === 'double') indices.push(i, i + 2, i + 1, i, i + 3, i + 2);
    },
  );
  const stride = plane.sidedness === 'double' ? 12 : 6;
  const selected = tier
    ? indices.filter((_, i) => levels[Math.floor(i / stride)]! >= tier)
    : indices;
  return { positions, normals, uvs, colors, indices: selected, material: frame.material };
}

export const compileGltfPlanePrimitiveData = (
  document: ProjectDocument,
  plane: PlaneNode,
  options: GltfGeometryOptions,
): GltfPrimitiveData[] => {
  const frontCorners: readonly [Vec3, Vec3, Vec3, Vec3] = [
    planeCorner(plane, 0, 0),
    planeCorner(plane, 1, 0),
    planeCorner(plane, 1, 1),
    planeCorner(plane, 0, 1),
  ];
  if (plane.leafCluster) {
    const frame = compilePlaneFace(document, plane, frontCorners, 'front', options);
    return frame ? [leafCrown(plane, frame, options.sprigTier)] : [];
  }
  const directions: readonly PlaneFaceDirection[] =
    plane.sidedness === 'double' ? ['front', 'back'] : ['front'];
  return directions.flatMap((direction) => {
    const data = compilePlaneFace(document, plane, frontCorners, direction, options);
    return data === null ? [] : [data];
  });
};
