import {
  CUBE_FACE_DIRECTIONS,
  type CubeFaceDirection,
  type CubeNode,
  type ProjectDocument,
  type TextureAsset,
  type Vec2,
  type Vec3,
} from '../../../../model';
import {
  FACE_UV_WEIGHTS,
  cubeFaceCorners,
  cubeGeometryPivot,
  cubeUnrotatedBounds,
} from '../../../../model';
import type { GltfPrimitiveData } from '../contract';
import { insetChartUvs, remapUvsByRect, uvInsetTexelsFor } from '../material/atlasPack';
import { scale3 } from '../../../../math/vec3';
import type { GltfPrimitiveEmitOptions } from './binary';

const FACE_NORMALS: Record<CubeFaceDirection, Vec3> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

const rotateUvs = (
  uvs: [Vec2, Vec2, Vec2, Vec2],
  rotation: 0 | 90 | 180 | 270,
): [Vec2, Vec2, Vec2, Vec2] => {
  const steps = rotation / 90;
  return uvs.map((_, index) => uvs[(index + steps) % 4]) as [Vec2, Vec2, Vec2, Vec2];
};

const compileFaceUvs = (
  texture: TextureAsset | undefined,
  uv: readonly [number, number, number, number] | undefined,
  rotation: 0 | 90 | 180 | 270,
): number[] | undefined => {
  if (!texture || !uv) return undefined;
  const values = rotateUvs(
    FACE_UV_WEIGHTS.map(([s, t]): Vec2 => [
      uv[0] * (1 - s) + uv[2] * s,
      uv[1] * (1 - t) + uv[3] * t,
    ]) as [Vec2, Vec2, Vec2, Vec2],
    rotation,
  );
  const raw = values.flatMap(([u, v]) => [u / texture.width, v / texture.height]);
  return insetChartUvs(raw, texture.width, texture.height, uvInsetTexelsFor(texture.sampling));
};

export const compileGltfCubePrimitiveData = (
  document: ProjectDocument,
  cube: CubeNode,
  options: GltfPrimitiveEmitOptions,
): GltfPrimitiveData[] => {
  const pivot = cubeGeometryPivot(cube);
  const bounds = cubeUnrotatedBounds(cube);
  const from = bounds.from.map((value, index) => value - pivot[index] - cube.inflate) as [
    number,
    number,
    number,
  ];
  const to = bounds.to.map((value, index) => value - pivot[index] + cube.inflate) as [
    number,
    number,
    number,
  ];
  const primitives: GltfPrimitiveData[] = [];

  for (const direction of CUBE_FACE_DIRECTIONS) {
    const face = cube.faces[direction];
    if (!face.enabled || options.cubeFaceOcclusion?.get(cube.id)?.has(direction)) {
      continue;
    }
    const texture = face.textureId === null ? undefined : document.textures[face.textureId];
    const positions = cubeFaceCorners(direction, from, to).flatMap((position) =>
      scale3(position, options.unitScale),
    );
    const normal = FACE_NORMALS[direction];
    const normals = [normal, normal, normal, normal].flatMap((value) => value);
    const rawUvs = compileFaceUvs(texture, face.uv, face.rotation ?? 0);
    const uvs =
      face.textureId === null
        ? rawUvs
        : remapUvsByRect(rawUvs, options.uvRectByTextureId?.get(face.textureId));
    const material =
      face.textureId === null ? undefined : options.materialByTextureId.get(face.textureId);
    primitives.push({
      positions,
      normals,
      ...(uvs ? { uvs } : {}),
      ...(material === undefined ? {} : { material }),
      indices: [0, 1, 2, 0, 2, 3],
    });
  }
  return primitives;
};
