import * as THREE from 'three';
import type { RegionalVoxelDirectory } from '../../../spec/regionalIndex';
import { checkVoxel, voxelTrimProof, type VoxelTrim } from '../../../spec/regionalVoxels';
import type { ThreeGltf } from '../adapter';
import { verifiedRegionalFile } from '../regionalSource';

type VoxelModels = { exterior: ThreeGltf; interior?: ThreeGltf };
interface VoxelTrimSource {
  points: THREE.DataTexture;
  triangles: number;
  panes: boolean;
  bounds: THREE.Box3;
  rows: VoxelTrim[];
}

// GLTFLoader keeps the quantization transform on joint zero for leaf rigs.
function voxelTrimPart(mesh: THREE.Mesh, origin: THREE.Matrix4) {
  const skin = (mesh as THREE.SkinnedMesh).skeleton;
  const transform = origin.clone();
  if (skin) transform.multiply(skin.bones[0]!.matrixWorld).multiply(skin.boneInverses[0]!);
  else transform.multiply(mesh.matrixWorld);
  return {
    geometry: mesh.geometry,
    pane: !!(mesh.material as THREE.Material).userData.ashfoxPane,
    transform,
    normal: new THREE.Matrix3().getNormalMatrix(transform),
  };
}

function writeVoxelTrim(
  out: Float32Array,
  k: number,
  part: ReturnType<typeof voxelTrimPart>,
  row: VoxelTrim,
  id: number,
  bounds: THREE.Box3,
) {
  const { geometry, transform, normal, pane } = part;
  const a = geometry.attributes,
    index = geometry.index!;
  const point = new THREE.Vector3(),
    n = new THREE.Vector3(),
    t = new THREE.Vector3();
  checkVoxel(
    index && row.start + row.count <= index.count && (pane || (a.ashfoxLayer && a._pom_bounds)),
  );
  for (let i = row.start; i < row.start + row.count; i++) {
    const j = index.getX(i);
    point.fromBufferAttribute(a.position!, j).applyMatrix4(transform);
    bounds.expandByPoint(point);
    if (a.normal!.itemSize === 1) {
      const code = a.normal!.getX(j) - 8;
      n.set(0, 0, 0).setComponent(code >> 1, code & 1 ? -1 : 1);
    } else n.fromBufferAttribute(a.normal!, j);
    n.applyNormalMatrix(normal);
    t.fromBufferAttribute(a.tangent!, j).transformDirection(transform);
    point.toArray(out, k);
    out[k + 3] = a.ashfoxLayer?.getX(j) ?? 0;
    n.toArray(out, k + 4);
    out[k + 7] = a.color?.getX(j) ?? 1;
    t.toArray(out, k + 8);
    out[k + 11] = a.tangent!.getW(j);
    out[k + 12] = a.uv!.getX(j);
    out[k + 13] = a.uv!.getY(j);
    out[k + 14] = id;
    out[k + 15] = Number(pane);
    const payload = pane ? a.color! : a._pom_bounds!;
    for (let c = 0; c < 4; c++) out[k + 16 + c] = payload.getComponent(j, c);
    k += 20;
  }
  return k;
}

// Upload one immutable view of just the authored trim ranges for all occurrences.
// The existing opaque draw pulls a triangle with a degenerate fourth corner.
async function voxelTrims(d: RegionalVoxelDirectory, models: VoxelModels) {
  checkVoxel(models.exterior && d.bricks.length);
  const rows = d.trim!,
    parts = new Map<string, ReturnType<typeof voxelTrimPart>>();
  const [width, , depth] = d.size!;
  const [x, y, z] = d.bricks[0]!.at;
  const origin = new THREE.Matrix4().makeTranslation(
    width / 2 - 16 * x,
    -d.originY! - 16 * y,
    depth / 2 - 16 * z,
  );
  for (const role of ['exterior', 'interior'] as const) {
    const model = models[role];
    for (const { digest, data } of voxelTrimProof(d, role, model?.parser.json))
      await verifiedRegionalFile(new TextEncoder().encode(data), 'sha256:' + digest, 'voxel trim');
    model?.scene.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      const ref = model.parser.associations.get(mesh) as {
        meshes: number;
        primitives: number;
      };
      parts.set([role, ref.meshes, ref.primitives].join('/'), voxelTrimPart(mesh, origin));
    });
  }
  if (!rows.length) return;
  const count = rows.reduce((n, row) => n + row.count, 0),
    height = Math.ceil((count * 5) / 1024);
  const data = new Float32Array(height * 4096),
    bounds = new THREE.Box3();
  let k = 0,
    panes = false;
  for (const [id, row] of rows.entries()) {
    const part = parts.get([row.role, row.mesh, row.primitive].join('/'));
    checkVoxel(part);
    panes ||= part.pane;
    k = writeVoxelTrim(data, k, part!, row, id, bounds);
  }
  const points = new THREE.DataTexture(data, 1024, height, THREE.RGBAFormat, THREE.FloatType);
  points.needsUpdate = true;
  return { points, panes, triangles: count / 3, bounds, rows };
}

class VoxelTrimPlacement {
  readonly hidden: Uint32Array;
  constructor(readonly source: VoxelTrimSource) {
    this.hidden = new Uint32Array(4 * Math.ceil(source.rows.length / 128));
  }
  carrier(id: number) {
    const word = id >> 5,
      bit = 1 << (id & 31);
    let missing = 0;
    return (shown: boolean) => {
      missing += shown ? -1 : 1;
      if (missing) this.hidden[word]! |= bit;
      else this.hidden[word]! &= ~bit;
    };
  }
}
export { voxelTrims, VoxelTrimPlacement };
export type { VoxelModels, VoxelTrimSource };
