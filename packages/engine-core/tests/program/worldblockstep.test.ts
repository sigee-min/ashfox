import assert from 'node:assert/strict';
import { compileWorld } from '../../src/compiler/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { chunkTerrainMesh, type BlockMesh } from './blockglb';
import { borderFaces, seamHoles, type ChunkBorder } from './blockseam';

/*
 * G4 on a world whose chunk size is not a multiple of every LOD step (50 m chunks: LOD2 meshes
 * 13 columns of 50/13 m, not 4 m). The min-wall rule must read the neighbour's real columns,
 * anchored at its own chunk origin, or a border opens see-through holes.
 */

const SOURCE = `ashfox 1
world odd_step {
  terrain {
    size = 100u;
    chunk_size = 50u;
    streaming = true;
    sea_level = -40;
    ocean_floor = -60;
    seed = 12;
    hydrology { rivers = 0; lakes = false; }
  }
  atmosphere { preset = clear_day; sun_elevation = 40deg; sun_azimuth = 135deg; }
  region meadow { landform = continent; at = (-10, 5); radius = 80; elevation = 12; climate = temperate; blend = 20; }
  region crag { landform = ridged_spire; at = (8, -6); radius = 30; elevation = 50; climate = tundra; blend = 12; }
}`;

const LODS = [0, 1, 2] as const;

const runTests = async (): Promise<void> => {
  const product = compileWorld(parseWorldSource(SOURCE, 'odd_step.ashfox'));
  const hf = product.heightfield;
  // Nominal LOD2 step 4 m does not divide 50 m chunks: LOD2 meshes 13 columns of 50/13 m.
  assert.equal(hf.chunkSize % 4, 2, 'fixture chunk size is not a multiple of the LOD2 step');
  const bundle = buildWorldGltfBundle(product);
  const k = hf.chunksPerAxis;
  const half = hf.size * 0.5;
  const lods: BlockMesh[][] = bundle.chunks.map((c) =>
    LODS.map((lod) => chunkTerrainMesh(c.glbBytes, c.cx, c.cz, lod)),
  );
  const at = (cx: number, cz: number) => lods[cz * k + cx]!;
  let pairs = 0;
  for (let cz = 0; cz < k; cz += 1) {
    for (let cx = 0; cx < k; cx += 1) {
      const [x0, z0] = [-half + cx * hf.chunkSize, -half + cz * hf.chunkSize];
      const borders: [BlockMesh[], ChunkBorder][] = [];
      if (cx + 1 < k)
        borders.push([
          at(cx + 1, cz),
          { axis: 0, plane: x0 + hf.chunkSize, lo: z0, hi: z0 + hf.chunkSize },
        ]);
      if (cz + 1 < k)
        borders.push([
          at(cx, cz + 1),
          { axis: 2, plane: z0 + hf.chunkSize, lo: x0, hi: x0 + hf.chunkSize },
        ]);
      for (const [other, border] of borders) {
        for (const la of LODS) {
          for (const lb of LODS) {
            const a = borderFaces(at(cx, cz)[la]!, border);
            const b = borderFaces(other[lb]!, border);
            const { holeM } = seamHoles(a, b, border);
            assert.equal(holeM, 0, `c_${cx}_${cz} axis ${border.axis} LOD${la}|${lb} hole metres`);
            pairs += 1;
          }
        }
      }
    }
  }
  assert.equal(pairs, 4 * 9, 'every border and LOD pairing was measured');
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runTests();
if (Array.isArray(bucket)) {
  bucket.push(pending);
} else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
