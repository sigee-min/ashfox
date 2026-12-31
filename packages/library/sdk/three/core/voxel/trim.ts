import * as THREE from 'three';
import { regionalLayerReach } from '../regionalRelief';
import type {
  RegionalLayer,
  RegionalVoxelDirectory,
  RegionalFragment,
  RegionalArchetype,
} from '../../../spec/regionalIndex';
import {
  checkVoxel,
  voxelTrimDigest,
  voxelTrimRuns,
  type VoxelTrimTables,
  type VoxelTrim,
} from '../../../spec/regionalVoxels';
import type { ThreeGltf } from '../adapter';
import { casterRanges } from '../regionalCasters';
import { verifiedRegionalFile } from '../regionalSource';

type VoxelModels = ReadonlyMap<RegionalFragment, ThreeGltf>;
interface VoxelTrimSource {
  reach: number;
  points: THREE.DataTexture;
  triangles: number;
  bounds: THREE.Box3;
  rows: (VoxelTrim & {
    panes: number;
    opaque: number;
    shadowBounds: THREE.Box3;
  })[];
}

// GLTFLoader keeps the quantization transform on joint zero for leaf rigs.
function voxelTrimPart(
  mesh: THREE.Mesh,
  origin: THREE.Matrix4,
  cuts: ReturnType<typeof casterRanges>,
) {
  const skin = (mesh as THREE.SkinnedMesh).skeleton;
  const transform = origin.clone();
  if (skin) transform.multiply(skin.bones[0]!.matrixWorld).multiply(skin.boneInverses[0]!);
  else transform.multiply(mesh.matrixWorld);
  return {
    cuts,
    point: new THREE.Vector3(),
    n: new THREE.Vector3(),
    t: new THREE.Vector3(),
    geometry: mesh.geometry,
    pane: !!(mesh.material as THREE.Material).userData.ashfoxPane,
    transform,
    normal: new THREE.Matrix3().getNormalMatrix(transform),
  };
}

// Retained trim can span several bricks. Keep the baked edge word and extents
// in the pane and tangent sign lanes only on whole, grid-aligned sides.
function voxelTrimEdges(
  out: Float32Array,
  k: number,
  { geometry, n }: ReturnType<typeof voxelTrimPart>,
  j: number,
) {
  const { _sky_edge: sky, _light_st: light } = geometry.attributes;
  if (!sky || !light || Math.max(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)) <= 0.9999) return;
  for (let v = k - 40; v <= k; v += 20)
    for (let a = v; a < v + 3; a++) {
      const x = out[a]!;
      if (Math.abs(x - Math.round(x)) >= 0.001) return;
    }
  const edge = Math.round(sky.getZ(j) * 255) + 256 * Math.round(sky.getW(j) * 255);
  const size = light.getZ(j) + 256 * light.getW(j);
  for (let v = k - 40; v <= k; v += 20) {
    out[v + 15] = 1 + edge;
    out[v + 11] = out[v + 11]! * (1 + size);
  }
}

function writeVoxelTrim(
  out: Float32Array,
  k: number,
  part: ReturnType<typeof voxelTrimPart>,
  start: number,
  count: number,
  id: number,
  bounds: THREE.Box3,
  shadowBounds: THREE.Box3,
) {
  const { geometry, transform, normal, pane, point, n, t } = part;
  const a = geometry.attributes,
    index = geometry.index!;
  checkVoxel(index && start + count <= index.count && (pane || (a.ashfoxLayer && a._pom_bounds)));
  for (let i = start; i < start + count; i++) {
    const j = index.getX(i);
    point.fromBufferAttribute(a.position!, j).applyMatrix4(transform);
    bounds.expandByPoint(point);
    if (!pane) shadowBounds.expandByPoint(point);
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
    out[k + 15] = pane ? -1 : 0;
    if (!pane && (i - start) % 3 === 2) voxelTrimEdges(out, k, part, j);
    const payload = pane ? a.color! : a._pom_bounds!;
    for (let c = 0; c < 4; c++) out[k + 16 + c] = payload.getComponent(j, c);
    k += 20;
  }
  return k;
}

function writeTrimSlots(
  data: Float32Array,
  k: number,
  part: ReturnType<typeof voxelTrimPart>,
  start: number,
  n: number,
  sources: ReadonlyMap<number, number>,
) {
  for (const cut of part.cuts ?? []) {
    const first = Math.max(start, cut.first),
      end = Math.min(start + n, cut.end);
    if (first >= end) continue;
    const slot = data.length - k / 60;
    data.fill(sources.get(cut.target) ?? 0, slot - (end - start) / 3, slot - (first - start) / 3);
  }
}

// Upload one immutable view of just the authored trim ranges for all occurrences.
// The existing opaque draw pulls a triangle with a degenerate fourth corner.
async function voxelTrims(
  d: RegionalVoxelDirectory,
  tables: VoxelTrimTables,
  models: VoxelModels,
  fragments: readonly RegionalFragment[],
  layers: readonly RegionalLayer[],
  owner?: readonly [number, number, number],
  design?: RegionalArchetype,
) {
  const rows: VoxelTrimSource['rows'] = [];
  let count = 0;
  const [width, , depth] = d.size!;
  const [x, y, z] = owner ?? [0, 0, 0];
  const origin = new THREE.Matrix4().makeTranslation(
    width / 2 - 16 * x,
    -d.originY! - 16 * y,
    depth / 2 - 16 * z,
  );
  for (const f of fragments) {
    const model = models.get(f);
    const table = tables.get(f.id);

    checkVoxel(table && model);
    const { buffer, byteOffset, byteLength } = table.data;
    const bytes = new Uint8Array(buffer as ArrayBuffer, byteOffset, byteLength);
    await verifiedRegionalFile(bytes, 'sha256:' + voxelTrimDigest(model.parser.json), 'voxel trim');
    count += voxelTrimRuns(table, model.parser.json);
  }
  if (!count) return;
  checkVoxel(owner);
  // The end of the same texture holds one local fixture slot per retained triangle.
  const sources = new Map<number, number>();
  design?.lights?.forEach((light, i) => {
    for (const member of light.members) sources.set(member.target, i + 1);
  });
  const height = Math.ceil((count * 5 + (design ? Math.ceil(count / 12) : 0)) / 1024);
  const data = new Float32Array(height * 4096),
    bounds = new THREE.Box3();
  let k = 0;
  for (const f of fragments) {
    const table = tables.get(f.id),
      model = models.get(f);
    checkVoxel(table && model);
    const parts = new Map<number, ReturnType<typeof voxelTrimPart>>();
    model.scene.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      const ref = model.parser.associations.get(mesh) as {
        meshes: number;
        primitives: number;
      };
      const cuts = casterRanges(
        design?.targets,
        f.id.startsWith('interior/'),
        ref.meshes,
        ref.primitives,
        'exclude',
        f.id,
      );
      parts.set(ref.meshes * 65536 + ref.primitives, voxelTrimPart(mesh, origin, cuts));
    });
    const base = rows.length;
    for (const row of table.rows)
      rows.push({
        ...row,
        panes: 0,
        opaque: 0,
        shadowBounds: new THREE.Box3(),
      });
    voxelTrimRuns(table, model.parser.json, (key, start, n, id) => {
      const part = parts.get(key);
      checkVoxel(part);
      rows[base + id]![part.pane ? 'panes' : 'opaque'] += n / 3;
      writeTrimSlots(data, k, part, start, n, sources);
      k = writeVoxelTrim(data, k, part, start, n, base + id, bounds, rows[base + id]!.shadowBounds);
    });
  }
  const points = new THREE.DataTexture(data, 1024, height, THREE.RGBAFormat, THREE.FloatType);
  points.needsUpdate = true;
  let reach = 0;
  for (let i = 0; i < k; i += 60) {
    if (data[i + 15]! < 0) continue;
    reach = Math.max(reach, regionalLayerReach(layers[data[i + 3]!]!));
  }
  return { points, triangles: count / 3, bounds, rows, reach };
}

class VoxelTrimPlacement {
  readonly supports: THREE.DataTexture;
  readonly pages = new Map<string, Uint8Array>();
  panes = 0;
  opaque = 0;
  changed?: (bounds: THREE.Box3) => void;
  constructor(readonly source: VoxelTrimSource) {
    for (const row of source.rows) {
      this.panes += row.panes;
      this.opaque += row.opaque;
    }
    const width = Math.min(512, source.rows.length);
    const height = Math.ceil(source.rows.length / width);
    this.supports = new THREE.DataTexture(
      new Uint8Array(width * height * 2),
      width,
      height,
      THREE.RGFormat,
    );
  }
  // The open side belongs to the carrier set. A bevel normal can point into
  // the wall, so use the most exposed published face of the supports.
  resolve() {
    const data = this.supports.image.data!;
    for (const [id, row] of this.source.rows.entries()) {
      let sky = 0;
      for (const [x, y, z] of row.cells) {
        const page = this.pages.get([x >> 4, y >> 4, z >> 4].join());
        if (!page) continue;
        const cell = (x & 15) + 16 * (z & 15) + 256 * (y & 15);
        for (let f = 0; f < 6; f++) sky = Math.max(sky, page[2 * (4096 * f + cell)]! & 254);
      }
      data[id * 2 + 1] = sky;
    }
    this.supports.needsUpdate = true;
  }
  carrier(id: number) {
    let missing = 0;
    return (shown: boolean) => {
      const visible = missing === 0;
      missing += shown ? -1 : 1;
      if (visible === (missing === 0)) return;
      const row = this.source.rows[id]!;
      this.panes += shown ? row.panes : -row.panes;
      this.opaque += shown ? row.opaque : -row.opaque;
      this.supports.image.data![id * 2] = Number(!shown);
      this.supports.needsUpdate = true;
      this.changed?.(row.shadowBounds);
    };
  }
}
export { voxelTrims, VoxelTrimPlacement };
export type { VoxelModels, VoxelTrimSource };
