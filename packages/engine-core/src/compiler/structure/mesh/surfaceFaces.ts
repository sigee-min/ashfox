import { WORLD_FACE_EDGE as edge } from '../../../../../library/sdk/spec/worldManifest';
import { classifyContact, packFaceEdgeWord, remapFaceEdgeToUv } from '../../../math/faceEdge';
import type { StructureBakedBatch, StructureGrid, StructureProduct } from '../contract';
import { nativeVoxelAt } from '../gridQuery';
import { structureFrameOffset } from '../meta/frame';

type Mesh = Pick<StructureBakedBatch, 'positions' | 'normals' | 'uvs'>;
type P3 = readonly [number, number, number];
const artificial = { surfaceFlags: [] };
export interface SurfaceContact {
  readonly ground: number;
  readonly water: number;
}
function kind(grid: StructureGrid, p: P3, n: P3, d: P3, contact: SurfaceContact) {
  const x = p[0] + d[0],
    y = p[1] + d[1],
    z = p[2] + d[2];
  if (d[1] < 0) {
    if (p[1] === contact.water) return edge.kindWaterContact;
    if (p[1] === contact.ground) return edge.kindGroundContact;
  }
  const at = (a: number, b: number, c: number) => nativeVoxelAt(grid, a, b, c) - 1;
  const beside = at(x, y, z);
  const front = at(x + n[0], y + n[1], z + n[2]);
  const back = at(p[0] - n[0], p[1] - n[1], p[2] - n[2]);
  return classifyContact(artificial, front, beside, at(...p), d[1] < 0, back);
}

function lowestLayer(grid: StructureGrid) {
  const area = grid.size[0] * grid.size[2];
  for (let i = 0; i < grid.voxels.length; i++)
    if (grid.voxels[i]! > 0 && grid.customTags[i] === null) return Math.floor(i / area);
  return 0;
}

// Resolve the actual UV axes after rotation, demotion and the final atlas collapse.
function quad(mesh: Mesh, i: number, origin: P3, grid: StructureGrid, contact: SurfaceContact) {
  const { positions: p, normals: n, uvs: uv } = mesh;
  const k = i * 3,
    j = i * 2;
  const normal: P3 = [n[k]!, n[k + 1]!, n[k + 2]!];
  const axis = (a: number, b: number) => Math.sign(p[k + b + a]! - p[k + a]!);
  const dir = (b: number): P3 => [axis(0, b), axis(1, b), axis(2, b)];
  const u = dir(3),
    v = dir(9);
  const span = (b: number) =>
    Math.max(...[0, 1, 2].map((a) => Math.abs(p[k + b + a]! - p[k + a]!)));
  const sample = (b: number, d: P3) => {
    const cell = (a: number) =>
      Math.floor(
        p[k + b + a]! -
          origin[a]! -
          0.001 * (normal[a]! + d[a]! + (b === 0 ? -1 : 1) * (d === u || d === nu ? v : u)[a]!),
      );
    return kind(grid, [cell(0), cell(1), cell(2)], normal, d, contact);
  };
  const nu: P3 = [-u[0], -u[1], -u[2]],
    nv: P3 = [-v[0], -v[1], -v[2]];
  const rot = uv[j] === uv[j + 2];
  const word = packFaceEdgeWord(sample(0, nu), sample(6, u), sample(0, nv), sample(6, v));
  return remapFaceEdgeToUv(word, span(3), span(9), rot, uv[j + 1]! > uv[j + 7]!);
}

export function structureFaceSampler(
  { grid, lighting }: Pick<StructureProduct, 'grid' | 'lighting'>,
  placement?: SurfaceContact,
) {
  const origin = structureFrameOffset(grid),
    contact = placement ?? { ground: lowestLayer(grid), water: -1 };
  return (mesh: Mesh) => {
    const count = mesh.positions.length / 3;
    const faceEdge = new Uint8Array(2 * count),
      faceSt = new Uint8Array(2 * count);
    const exposure = new Float32Array(count).fill(1);
    for (let i = 0; i + 3 < count; i += 4) {
      const data = quad(mesh, i, origin, grid, contact);
      const at = (a: number) =>
        Math.floor(
          (mesh.positions[i * 3 + a]! + mesh.positions[i * 3 + 6 + a]!) / 2 -
            origin[a]! +
            mesh.normals[i * 3 + a]! * 0.001,
        );
      const x = at(0),
        y = at(1),
        z = at(2);
      const [w, h, d] = grid.size;
      const sky =
        x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d
          ? lighting.sky[(y * d + z) * w + x]! / 255
          : 1;
      for (let v = i; v < i + 4; v++) {
        faceEdge.set(data.edge, 2 * v);
        faceSt.set(data.st, 2 * v);
        exposure[v] = sky;
      }
    }
    return { faceEdge, faceSt, exposure };
  };
}
