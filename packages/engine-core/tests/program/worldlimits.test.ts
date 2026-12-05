import assert from 'node:assert/strict';
import { compileWorld } from '../../src/compiler/world';
import { chunkLodBlockSizes } from '../../src/export/targets/gltf/world/worldBorder';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import {
  WORLD_TERRAIN_SIZE_MAX,
  worldHorizonOuterHalf,
  worldHorizonStep,
} from '../../src/project/world/limits';

// World budgets are owned by project/world/limits.ts: a source beyond them fails at parse
// time with a world.syntax diagnostic naming the field, instead of exhausting the build worker.
const world = (terrain: string, extra = ''): string =>
  `ashfox 1\nworld probe {\n  outputs = [glb];\n  terrain {\n${terrain}\n  }\n${extra}\n}\n`;

const rejects = (source: string, expected: RegExp): void => {
  assert.throws(
    () => parseWorldSource(source, 'probe.ashfox'),
    (error: unknown) =>
      error instanceof WorldInputError &&
      error.detail.code === 'world.syntax' &&
      expected.test(error.detail.expected),
    expected.source,
  );
};

assert.equal(WORLD_TERRAIN_SIZE_MAX, 2048);
// 4096u was accepted before and its 256x256-column horizon exhausted the 512 MB worker.
rejects(world('size = 4096u; chunk_size = 256u;'), /terrain size in \[64, 2048\]/);
parseWorldSource(world('size = 2048u; chunk_size = 256u;'), 'probe.ashfox');
// Heightfield and LOD0 column budgets.
rejects(world('size = 1024u; chunk_size = 64u; chunk_quads = 128;'), /at most 1025 samples/);
rejects(world('size = 2048u; chunk_size = 64u;'), /at most 1024 columns per axis/);
parseWorldSource(world('size = 1024u; chunk_size = 64u;'), 'probe.ashfox');

// Every authored height shares one closed range.
const region = (elevation: string): string =>
  `region peak { landform = ridged_spire; at = (0, 0); radius = 80; elevation = ${elevation}; }`;
rejects(world('size = 256u;', region('5000')), /region elevation in \[-512, 512\]/);
rejects(world('size = 256u; sea_level = 9000;'), /sea_level in \[-512, 512\]/);
rejects(world('size = 256u; ocean_floor = -9000;'), /ocean_floor in \[-512, 512\]/);
rejects(
  world('size = 256u;', 'settlement hold { at = (0, 0); flatten { elevation = 800; } }'),
  /settlement elevation in \[-512, 512\]/,
);
rejects(
  world('size = 256u;', 'landmark spire { kind = monolith; at = (0, 0); elevation = 600; }'),
  /landmark elevation in \[-512, 512\]/,
);

// The horizon downsamples with `layerM = step`, so tall worlds cut risers at the horizon step
// rather than per 1 m block layer and geometry stays bounded by column count.
const tall = compileWorld(parseWorldSource(world('size = 512u;', region('512')), 'tall.ashfox'));
const step = worldHorizonStep(tall.heightfield.size);
const cols = tall.heightfield.size / step;
const half = -tall.heightfield.size * 0.5;
const horizon = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step, {
  downsample: {
    mode: 'min',
    layerM: tall.heightfield.size / cols,
    baseStepM: chunkLodBlockSizes(tall.heightfield)[0]!,
  },
});
const fullDetail = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step);
const quads = (mesh: typeof horizon): number => mesh.terrain.indices.length / 6;
// One top quad plus at most eight horizon-step riser quads in four directions per column.
assert.ok(quads(horizon) <= cols * cols * 9, `horizon quads ${quads(horizon)} exceed column bound`);
assert.ok(
  quads(horizon) <= quads(fullDetail),
  'downsampled horizon must not exceed un-downsampled risers',
);

// Outer horizon perimeter rings extend to >= 2,000 m while staying chunk-aligned and <= 2 draws.
assert.equal(worldHorizonOuterHalf(256, 64), 2048);
assert.equal(worldHorizonOuterHalf(384, 64), 2048);
const horizonGlb = buildWorldHorizonGlb(tall);
const glbJsonLen = new DataView(horizonGlb.buffer, horizonGlb.byteOffset, 16).getUint32(12, true);
const glbDoc = JSON.parse(
  Buffer.from(horizonGlb.buffer, horizonGlb.byteOffset + 20, glbJsonLen).toString('utf8'),
) as {
  meshes: { primitives: { attributes: { POSITION: number } }[] }[];
  accessors: { min?: number[]; max?: number[] }[];
};
assert.ok(glbDoc.meshes.length <= 2, `horizon meshes ${glbDoc.meshes.length} exceed 2 draw calls`);
const posAcc = glbDoc.accessors[glbDoc.meshes[0]!.primitives[0]!.attributes.POSITION!]!;
assert.ok(
  (posAcc.min?.[0] ?? 0) <= -2000 && (posAcc.max?.[0] ?? 0) >= 2000,
  'outer horizon X < 2km',
);
assert.ok(
  (posAcc.min?.[2] ?? 0) <= -2000 && (posAcc.max?.[2] ?? 0) >= 2000,
  'outer horizon Z < 2km',
);

// Outer horizon ring boundaries (16->32m and 32->64m) stitch every vertical step without holes.
const alpine = compileWorld(
  parseWorldSource(world('size = 384u; chunk_size = 64u;', region('210')), 'alpine.ashfox'),
);
const alpineGlb = buildWorldHorizonGlb(alpine);
const alpineJsonLen = new DataView(alpineGlb.buffer, alpineGlb.byteOffset, 16).getUint32(12, true);
const glbBinStart = 20 + alpineJsonLen + 8;
const fullDoc = JSON.parse(
  Buffer.from(alpineGlb.buffer, alpineGlb.byteOffset + 20, alpineJsonLen).toString('utf8'),
) as {
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  accessors: { bufferView: number; byteOffset?: number; count: number; componentType: number }[];
  meshes: { primitives: { attributes: { POSITION: number }; indices: number }[] }[];
};
const prim0 = fullDoc.meshes[0]!.primitives[0]!;
const posAcc0 = fullDoc.accessors[prim0.attributes.POSITION]!;
const posBv = fullDoc.bufferViews[posAcc0.bufferView]!;
const posStride = (posBv.byteStride ?? 12) / 4;
const posOff = glbBinStart + (posBv.byteOffset ?? 0) + (posAcc0.byteOffset ?? 0);
const hPos = new Float32Array(
  alpineGlb.buffer.slice(
    alpineGlb.byteOffset + posOff,
    alpineGlb.byteOffset + posOff + posBv.byteLength,
  ),
);
const idxAcc = fullDoc.accessors[prim0.indices]!;
const idxBv = fullDoc.bufferViews[idxAcc.bufferView]!;
const idxOff = glbBinStart + (idxBv.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
const hIdx =
  idxAcc.componentType === 5125
    ? new Uint32Array(
        alpineGlb.buffer.slice(
          alpineGlb.byteOffset + idxOff,
          alpineGlb.byteOffset + idxOff + idxAcc.count * 4,
        ),
      )
    : new Uint16Array(
        alpineGlb.buffer.slice(
          alpineGlb.byteOffset + idxOff,
          alpineGlb.byteOffset + idxOff + idxAcc.count * 2,
        ),
      );
const topCols: { x0: number; x1: number; z0: number; z1: number; y: number }[] = [];
const wallsAtX: { x: number; z0: number; z1: number; y0: number; y1: number }[] = [];
for (let i = 0; i < hIdx.length; i += 3) {
  const a = hIdx[i]! * posStride;
  const b = hIdx[i + 1]! * posStride;
  const c = hIdx[i + 2]! * posStride;
  const minX = Math.min(hPos[a]!, hPos[b]!, hPos[c]!);
  const maxX = Math.max(hPos[a]!, hPos[b]!, hPos[c]!);
  const minY = Math.min(hPos[a + 1]!, hPos[b + 1]!, hPos[c + 1]!);
  const maxY = Math.max(hPos[a + 1]!, hPos[b + 1]!, hPos[c + 1]!);
  const minZ = Math.min(hPos[a + 2]!, hPos[b + 2]!, hPos[c + 2]!);
  const maxZ = Math.max(hPos[a + 2]!, hPos[b + 2]!, hPos[c + 2]!);
  if (Math.abs(maxY - minY) < 1e-4 && maxX - minX >= 15) {
    topCols.push({ x0: minX, x1: maxX, z0: minZ, z1: maxZ, y: minY });
  } else if (Math.abs(maxX - minX) < 1e-4 && maxY - minY > 1e-3 && maxZ - minZ >= 15) {
    wallsAtX.push({ x: minX, z0: minZ, z1: maxZ, y0: minY, y1: maxY });
  }
}
for (const seamX of [256, 320]) {
  const left = topCols.filter((c) => Math.abs(c.x1 - seamX) < 1e-3 && c.z0 >= -192 && c.z1 <= 192);
  const right = topCols.filter((c) => Math.abs(c.x0 - seamX) < 1e-3 && c.z0 >= -192 && c.z1 <= 192);
  const seamWalls = wallsAtX.filter((w) => Math.abs(w.x - seamX) < 1e-3);
  assert.ok(left.length > 0 && right.length > 0, `expected columns flanking seam x=${seamX}`);
  for (const lc of left) {
    const rc = right.find((r) => r.z0 <= lc.z0 + 1e-3 && r.z1 >= lc.z1 - 1e-3)!;
    assert.ok(rc, `missing coarse neighbor across seam x=${seamX}`);
    if (Math.abs(lc.y - rc.y) > 1e-3) {
      const yLo = Math.min(lc.y, rc.y);
      const yHi = Math.max(lc.y, rc.y);
      const sealed = seamWalls.some(
        (w) =>
          w.z0 <= lc.z0 + 1e-3 && w.z1 >= lc.z1 - 1e-3 && w.y0 <= yLo + 1e-3 && w.y1 >= yHi - 1e-3,
      );
      assert.ok(sealed, `gap at seam x=${seamX} z=[${lc.z0},${lc.z1}] y=[${yLo},${yHi}]`);
    }
  }
}
console.log('world limits: size/grid/column/height budgets and per-run horizon risers ok');
