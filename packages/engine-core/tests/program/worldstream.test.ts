import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildGreedyVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { worldLod0ColumnGrid } from '../../src/export/targets/gltf/world/worldColumns';

// Streaming contracts of world exports: horizon meshed per chunk footprint (#R6-18), manifest chunk LOD
// distances (#R6-19) and the `.height.bin` rendered column-top format (#R6-20).
const SOURCE = `ashfox 1
world stream_vale {
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 21;
    erosion { hydraulic = 0.35; thermal = 0.25; }
    hydrology { rivers = 2; lakes = true; }
  }
  region central {
    landform = basin;
    at = (0, 0);
    radius = 60;
    elevation = 52;
    climate = temperate;
    blend = 12;
  }
}`;

const product = compileWorld(parseWorldSource(SOURCE, 'stream.ashfox'));
const bundle = buildWorldGltfBundle(product);
const manifest = JSON.parse(bundle.manifestJson) as {
  size: number;
  chunkSize: number;
  heightBin: {
    layout: string;
    samplesPerAxis: number;
    spacing: number;
    decodeMin: number;
    decodeMax: number;
  };
  chunks: { cx: number; cz: number; lodDistances: number[] }[];
};

const readGlb = (glb: Uint8Array) => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
    accessors: { bufferView: number; byteOffset?: number; componentType: number; count: number }[];
    bufferViews: { byteOffset?: number; byteStride?: number }[];
    meshes: { primitives: { attributes: { POSITION: number }; indices: number }[] }[];
  };
  const binStart = 20 + jsonLen + 8;
  const accessorBytes = (i: number) => {
    const acc = doc.accessors[i]!;
    return binStart + (doc.bufferViews[acc.bufferView]!.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  };
  const prim = doc.meshes[0]!.primitives[0]!;
  const posAcc = doc.accessors[prim.attributes.POSITION]!;
  const posStart = accessorBytes(prim.attributes.POSITION);
  const stride = doc.bufferViews[posAcc.bufferView]!.byteStride ?? 12;
  const positions = new Float32Array(posAcc.count * 3);
  for (let i = 0; i < posAcc.count * 3; i += 1) {
    positions[i] = view.getFloat32(posStart + Math.floor(i / 3) * stride + (i % 3) * 4, true);
  }
  const idxAcc = doc.accessors[prim.indices]!;
  const idxStart = accessorBytes(prim.indices);
  const indices =
    idxAcc.componentType === 5125
      ? new Uint32Array(glb.slice(idxStart, idxStart + idxAcc.count * 4).buffer)
      : new Uint16Array(glb.slice(idxStart, idxStart + idxAcc.count * 2).buffer);
  return { positions, indices };
};

// #R6-18: every horizon triangle lies inside one chunk footprint, and every chunk has some, so a
// runtime can drop the horizon under each streamed-in chunk.
{
  const { positions, indices } = readGlb(bundle.horizonGlbBytes);
  const cs = manifest.chunkSize;
  const origin = -manifest.size / 2;
  const perChunk = new Map<string, number>();
  for (let t = 0; t < indices.length; t += 3) {
    const xs = [0, 1, 2].map((k) => positions[indices[t + k]! * 3]!);
    const zs = [0, 1, 2].map((k) => positions[indices[t + k]! * 3 + 2]!);
    const cx = Math.floor((xs.reduce((a, b) => a + b) / 3 - origin) / cs);
    const cz = Math.floor((zs.reduce((a, b) => a + b) / 3 - origin) / cs);
    for (let k = 0; k < 3; k += 1) {
      assert.ok(
        xs[k]! >= origin + cx * cs - 1e-3 && xs[k]! <= origin + (cx + 1) * cs + 1e-3,
        `horizon triangle ${t / 3} x=${xs[k]} crosses chunk ${cx}_${cz}`,
      );
      assert.ok(
        zs[k]! >= origin + cz * cs - 1e-3 && zs[k]! <= origin + (cz + 1) * cs + 1e-3,
        `horizon triangle ${t / 3} z=${zs[k]} crosses chunk ${cx}_${cz}`,
      );
    }
    perChunk.set(`${cx}_${cz}`, (perChunk.get(`${cx}_${cz}`) ?? 0) + 1);
  }
  for (const c of manifest.chunks) {
    assert.ok((perChunk.get(`${c.cx}_${c.cz}`) ?? 0) > 0, `chunk ${c.cx}_${c.cz} has horizon`);
  }
}

// #R6-19: chunk metadata carries the LOD switch distances the GLB declares.
for (const c of manifest.chunks) assert.equal(c.lodDistances.length, 3);

// #R6-20: `.height.bin` decoded at column centres is the LOD0 top-face Y of that column.
{
  const fmt = manifest.heightBin;
  const grid = worldLod0ColumnGrid(product.heightfield);
  assert.equal(fmt.layout, 'column_top_u16');
  assert.equal(fmt.samplesPerAxis, grid.n);
  assert.equal(fmt.spacing, grid.step);
  const tol = (fmt.decodeMax - fmt.decodeMin) / 65535;
  for (const chunk of bundle.chunks.filter((c) => c.cx === 1 && c.cz === 0)) {
    const n = fmt.samplesPerAxis;
    assert.equal(chunk.heightBinBytes.length, n * n * 2);
    const view = new DataView(chunk.heightBinBytes.buffer, chunk.heightBinBytes.byteOffset);
    const ox = -manifest.size / 2 + chunk.cx * manifest.chunkSize;
    const oz = -manifest.size / 2 + chunk.cz * manifest.chunkSize;
    const lod0 = buildGreedyVoxelRegionMesh(product, ox, oz, manifest.chunkSize, grid.baseStep, 2);
    const { positions: p, normals: nrm, indices: idx } = lod0.terrain;
    const topY = (x: number, z: number): number[] => {
      const ys: number[] = [];
      for (let t = 0; t < idx.length; t += 3) {
        const [a, b, c] = [idx[t]!, idx[t + 1]!, idx[t + 2]!];
        if (nrm[a * 3 + 1]! < 0.99) continue;
        const [ax, az, bx, bz, cx, cz] = [
          p[a * 3]!,
          p[a * 3 + 2]!,
          p[b * 3]!,
          p[b * 3 + 2]!,
          p[c * 3]!,
          p[c * 3 + 2]!,
        ];
        const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
        const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
        const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
        if (l1 >= -1e-6 && l2 >= -1e-6 && 1 - l1 - l2 >= -1e-6) ys.push(p[a * 3 + 1]!);
      }
      return ys;
    };
    for (let k = 0; k < n; k += 1) {
      for (let i = 0; i < n; i += 1) {
        const h =
          fmt.decodeMin +
          (view.getUint16((k * n + i) * 2, true) / 65535) * (fmt.decodeMax - fmt.decodeMin);
        const ys = topY(ox + (i + 0.5) * fmt.spacing, oz + (k + 0.5) * fmt.spacing);
        assert.ok(
          ys.some((y) => Math.abs(y - h) <= tol),
          `height.bin column ${i},${k} = ${h} is not a rendered top face (${ys.join(', ')})`,
        );
      }
    }
  }
}
