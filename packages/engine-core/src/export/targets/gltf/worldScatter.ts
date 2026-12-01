import type { WorldScatterInstance } from '../../../compiler/world/contract';
import type { GltfBinaryWriter } from './binary';
import type { GltfMaterial, GltfMesh, GltfNode } from './contract';
import { compileGltfPrimitive } from './primitive';
import { quaternionFromEuler } from './spatial';

interface PropGeometry {
  readonly positions: number[];
  readonly normals: number[];
  readonly colors: number[];
  readonly indices: number[];
}

const faceVertices = (cx: number, y0: number, cz: number, hx: number, hy: number, hz: number) => {
  const y1 = y0 + hy * 2;
  return [
    {
      n: [0, 1, 0],
      v: [
        [cx - hx, y1, cz - hz],
        [cx - hx, y1, cz + hz],
        [cx + hx, y1, cz + hz],
        [cx + hx, y1, cz - hz],
      ],
    },
    {
      n: [0, 0, 1],
      v: [
        [cx - hx, y0, cz + hz],
        [cx + hx, y0, cz + hz],
        [cx + hx, y1, cz + hz],
        [cx - hx, y1, cz + hz],
      ],
    },
    {
      n: [0, 0, -1],
      v: [
        [cx + hx, y0, cz - hz],
        [cx - hx, y0, cz - hz],
        [cx - hx, y1, cz - hz],
        [cx + hx, y1, cz - hz],
      ],
    },
    {
      n: [1, 0, 0],
      v: [
        [cx + hx, y0, cz + hz],
        [cx + hx, y0, cz - hz],
        [cx + hx, y1, cz - hz],
        [cx + hx, y1, cz + hz],
      ],
    },
    {
      n: [-1, 0, 0],
      v: [
        [cx - hx, y0, cz - hz],
        [cx - hx, y0, cz + hz],
        [cx - hx, y1, cz + hz],
        [cx - hx, y1, cz - hz],
      ],
    },
  ] as const;
};

const pushBox = (
  geom: PropGeometry,
  cx: number,
  y0: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  rgb: readonly [number, number, number],
): void => {
  for (const f of faceVertices(cx, y0, cz, hx, hy, hz)) {
    const base = geom.positions.length / 3;
    for (const p of f.v) {
      geom.positions.push(p[0], p[1], p[2]);
      geom.normals.push(f.n[0], f.n[1], f.n[2]);
      geom.colors.push(rgb[0], rgb[1], rgb[2], 1);
    }
    geom.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
};

const buildProceduralPropGeometry = (asset: string): PropGeometry => {
  const geom: PropGeometry = { positions: [], normals: [], colors: [], indices: [] };
  const lower = asset.toLowerCase();
  if (lower.includes('rock') || lower.includes('boulder') || lower.includes('stone')) {
    pushBox(geom, 0, 0, 0, 0.8, 0.55, 0.75, [0.46, 0.45, 0.44]);
    pushBox(geom, 0.15, 0.9, -0.1, 0.45, 0.25, 0.42, [0.54, 0.53, 0.52]);
    return geom;
  }
  const leaves: readonly [number, number, number] = lower.includes('pine')
    ? [0.16, 0.36, 0.2]
    : lower.includes('palm')
      ? [0.24, 0.54, 0.22]
      : [0.22, 0.48, 0.2];
  pushBox(geom, 0, 0, 0, 0.28, 1.4, 0.28, [0.36, 0.25, 0.16]);
  pushBox(geom, 0, 2.5, 0, 1.25, 1.0, 1.25, leaves);
  pushBox(geom, 0, 4.3, 0, 0.8, 0.75, 0.8, leaves);
  return geom;
};

/** Appends GPU-instanced scatter nodes (`EXT_mesh_gpu_instancing`) for a chunk. */
export const appendChunkScatterNodes = (
  instances: readonly WorldScatterInstance[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  materialIdx: number,
): boolean => {
  if (instances.length === 0) return false;
  const byAsset = new Map<string, WorldScatterInstance[]>();
  for (const inst of instances) {
    const list = byAsset.get(inst.asset) ?? [];
    list.push(inst);
    byAsset.set(inst.asset, list);
  }
  for (const asset of [...byAsset.keys()].sort()) {
    const group = byAsset.get(asset)!;
    const geom = buildProceduralPropGeometry(asset);
    const prim = compileGltfPrimitive(
      writer,
      geom.positions,
      geom.normals,
      undefined,
      undefined,
      materialIdx,
      geom.indices,
      geom.colors,
    );
    const meshIdx = meshes.push({ name: `scatter_${asset}`, primitives: [prim] }) - 1;
    const [tr, ro, sc]: [number[], number[], number[]] = [[], [], []];
    for (const inst of group) {
      const rq = quaternionFromEuler([0, (inst.rotationY * 180) / Math.PI, 0]);
      tr.push(inst.position[0], inst.position[1], inst.position[2]);
      ro.push(rq[0], rq[1], rq[2], rq[3]);
      sc.push(inst.scale, inst.scale, inst.scale);
    }
    const attributes = {
      TRANSLATION: writer.addFloatAccessor(tr, 3, false),
      ROTATION: writer.addFloatAccessor(ro, 4, false),
      SCALE: writer.addFloatAccessor(sc, 3, false),
    };
    children.push(
      nodes.push({
        name: `inst_${asset}`,
        mesh: meshIdx,
        extensions: { EXT_mesh_gpu_instancing: { attributes } },
      }) - 1,
    );
  }
  return true;
};

export const buildScatterMaterial = (): GltfMaterial => ({
  name: 'world_scatter',
  pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.88 },
});
