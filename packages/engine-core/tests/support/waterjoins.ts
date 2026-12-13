import * as THREE from 'three';
import { bindHorizonTiles } from '../../../library/sdk/three/core/worldQuery';
import assert from 'node:assert/strict';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';
import { evalWaterGerstner, readGlbWaterVertices, type GlbWaterVertex } from '../support/winding';

const fixture = (size: number) =>
  compileWithStdLook(
    parseWorldSource(
      `ashfox 1
world water_join {
 terrain { size = ${2 * size}u; chunk_size = ${size}u; sea_level = 0; ocean_floor = -18; edge = ocean; seed = 77; hydrology { rivers = 0; lakes = false; } }
 region island { landform = basin; at = (0, 0); radius = 38; elevation = 24; climate = temperate; blend = 12; }
}`,
      'water_join.ashfox',
    ),
  );
const base = fixture(64);
const hf = base.heightfield;
const heights = hf.heights.map((_, i) => ((i % hf.gridSize) * hf.cellSize < 64 ? 0 : -12));
const riverMask = hf.riverMask.map((_, i) =>
  Math.abs(Math.floor(i / hf.gridSize) * hf.cellSize - 32) < 12 ? 1 : 0,
);
const world = {
  ...base,
  water: [
    {
      ...base.water[0]!,
      id: 'sea',
      kind: 'ocean' as const,
      waveScale: 1.5,
      flowSpeedScale: 1,
      choppiness: 0.35,
    },
    {
      ...base.water[0]!,
      kind: 'river' as const,
      id: 'mouth',
      waveScale: 0.55,
      flowSpeedScale: 0.7,
      choppiness: 0.25,
    },
  ],
  heightfield: {
    ...hf,
    oceanFloor: -300,
    heights,
    riverMask,
    waterLevel: hf.waterLevel.map(() => 0.88),
  },
  rivers: [
    {
      id: 'mouth',
      width: 6,
      maxFlow: 8,
      points: [
        [-64, 0.88, -32],
        [64, 0.88, -32],
      ] as const,
    },
  ],
};
const bundle = buildWorldGltfBundle(world);

type V = GlbWaterVertex;
type Edge = readonly [V, V];
const key = (v: V) => [v.x, v.z].map((x) => Math.round(x * 1e6)).join('/');
// One micrometre in world space covers double transform roundoff. Packed fields match exactly.
const equal = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`);
const trace = (v: V, t: number, h: number) => ({
  phase: 0.46542113 * (0.860129 * v.x + 0.510077 * v.z - 4.591044 * t * v.motion![2]),
  xyz: evalWaterGerstner(v, t, v.motion![0] * h),
});
const compare = (a: Edge, b: Edge) => {
  for (const i of [0, 1] as const) {
    const { x, y, z, ...attrs } = a[i];
    const { x: bx, y: by, z: bz, ...other } = b[i];
    equal(x, bx);
    equal(y, by);
    equal(z, bz);
    assert.deepEqual(attrs, other);
  }
  for (const [t, h] of [
    [0, 0],
    [0.73, 1],
    [4.25, 2],
    [61, 0.05],
  ] as const) {
    const start = trace(a[0], t, h),
      end = trace(a[1], t, h);
    const startB = trace(b[0], t, h),
      endB = trace(b[1], t, h);
    equal(start.phase, startB.phase);
    equal(end.phase, endB.phase);
    for (const u of [0, 0.25, 0.5, 0.75, 1]) {
      start.xyz.forEach((x, i) =>
        equal(x * (1 - u) + end.xyz[i]! * u, startB.xyz[i]! * (1 - u) + endB.xyz[i]! * u),
      );
    }
  }
};
const decode = (glb: Uint8Array, suffix: string, extent: number) => {
  const indices: number[] = [];
  const vertices = readGlbWaterVertices(glb, suffix, indices);
  return { ...checkSurface(vertices, indices, extent), indices };
};
function checkSurface(vertices: V[], indices: ArrayLike<number>, extent: number, swapSize = 0) {
  const edges = new Map<string, Edge[]>();
  let area = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = vertices[indices[i]!]!,
      b = vertices[indices[i + 1]!]!,
      c = vertices[indices[i + 2]!]!;
    const twice = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z);
    assert.ok(twice > 0, 'nondegenerate upward water triangles');
    area += twice / 2;
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const k = [key(u), key(v)].sort().join(':');
      const list = edges.get(k) ?? [];
      list.push([u, v]);
      edges.set(k, list);
    }
  }
  equal(area, extent ** 2);
  const rim = new Map<string, Edge>();
  for (const [k, list] of edges) {
    if (list.length === 1) rim.set(k, list[0]!);
    else {
      assert.equal(list.length, 2, k);
      const [a, b] = list[1]!;
      // Each original edge was already animated above. Only retest joins
      // during swaps, including the four-way corner and the ocean perimeter.
      if (
        !swapSize ||
        [a, b].every(
          (v) =>
            Math.abs(v.x) <= swapSize &&
            Math.abs(v.z) <= swapSize &&
            (v.x % swapSize === 0 || v.z % swapSize === 0),
        )
      )
        compare(list[0]!, [b, a]);
    }
  }
  assert.equal(rim.size, extent === 8400 ? 256 : 4 * extent);
  return { edges, vertices, rim };
}
const far = decode(bundle.horizonGlbBytes, '_horizon_water', 8400);
for (const edge of far.rim.values())
  for (const v of edge) equal(Math.max(Math.abs(v.x), Math.abs(v.z)), 4200);
const chunks = bundle.chunks.map((c) =>
  [0, 1, 2].map((l) => {
    const s = decode(c.glbBytes, `_LOD${l}_water`, 64);
    for (const [k, e] of s.rim) {
      const back = far.edges.get(k)!;
      assert.equal(back.length, 2);
      compare(
        e,
        back.find(([a]) => key(a) === key(e[0]))!,
      );
    }
    assert.ok(s.vertices.some((v) => key(v) === '0/0'));
    return s;
  }),
);
for (const [i, j, axis] of [
  [0, 1, 'z'],
  [2, 3, 'z'],
  [0, 2, 'x'],
  [1, 3, 'x'],
] as const) {
  for (const a of chunks[i]!)
    for (const b of chunks[j]!) {
      const chain = [...a.rim]
        .filter(([k]) => b.rim.has(k))
        .sort(([, u], [, v]) => u[0][axis] - v[0][axis]);
      assert.equal(chain.length, 64);
      for (const [k, e] of chain) {
        const [start, end] = b.rim.get(k)!;
        compare(e, [end, start]);
      }
    }
}
const pick = (z: number) => chunks[0]![0]!.vertices.find((v) => Math.hypot(v.x, v.z - z) < 1e-6)!;
const mouth = pick(-32);
assert.ok(mouth.fx > 0 && mouth.marine > 0 && mouth.marine < 1);
assert.ok(mouth.motion![0] > 0.55 && mouth.motion![0] < 1.5);
const edge: Edge = [pick(-8), pick(-7)];
const residual = (h: number) =>
  Math.hypot(
    ...evalWaterGerstner(edge[1], 0.73, h).map(
      (x, i) =>
        x -
        (evalWaterGerstner(edge[0], 0.73, h)[i]! + evalWaterGerstner(pick(-6), 0.73, h)[i]!) / 2,
    ),
  );
equal(residual(0), 0);
assert.ok(residual(1.5) > 0.05);
for (const change of [{ z: -6.99 }, { depth: 0.25 }, { motion: [1.5, 0.35, 1.1] as const }]) {
  const altered = { ...edge[1], ...change };
  assert.throws(() => compare(edge, [edge[0], altered]));
  assert.notDeepEqual(trace(edge[1], 0.73, 1).xyz, trace(altered, 0.73, 1).xyz);
}

// Use the actual SDK's index rewrite, including partial loads, eviction and
// reverse reload. Check only the submitted draw range, never stale index tails.
const checkSwaps = (
  hf: typeof base.heightfield,
  far: ReturnType<typeof decode>,
  chunks: ReturnType<typeof decode>[][],
) => {
  const source = new THREE.BufferGeometry();
  source.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      far.vertices.flatMap((v) => [v.x, v.y, v.z]),
      3,
    ),
  );
  source.setIndex(far.indices);
  const mesh = new THREE.Mesh(source, new THREE.MeshBasicMaterial());
  mesh.userData.ashfoxRole = 'water';
  const tiles = bindHorizonTiles(mesh, hf);
  try {
    for (const active of [[1], [1, 0, 3], [3, 2], [], [2, 3, 0, 1]]) {
      tiles.refresh(new Set(active.map((i) => (i % 2) + '_' + Math.floor(i / 2))));
      const { index, drawRange } = mesh.geometry;
      const indices = Array.from(index!.array.slice(0, drawRange.count));
      const vertices = far.vertices.slice();
      for (const i of active) {
        const part = chunks[i]![i % 3]!;
        const base = vertices.length;
        for (const id of part.indices) indices.push(id + base);
        vertices.push(...part.vertices);
      }
      const result = checkSurface(vertices, indices, 8400, hf.chunkSize);
      assert.deepEqual([...result.rim.keys()].sort(), [...far.rim.keys()].sort());
    }
  } finally {
    tiles.dispose();
    source.dispose();
    mesh.material.dispose();
  }
};
checkSwaps(hf, far, chunks);

// The native render probes swap decoded samples while keeping the LOD0 oracle fixed.
export const seamSamples = [-8, -32].flatMap((z) => {
  const reference = pick(z);
  return [chunks[0]![0]!, chunks[1]![1]!, chunks[1]![2]!, far, chunks[1]![0]!].map(
    (part, index) => {
      const vertex = part.vertices.find((v) => Math.hypot(v.x, v.z - z) < 1e-6);
      assert.ok(vertex);
      return {
        label: z + '/' + ['west', 'east1', 'east2', 'horizon', 'east0'][index],
        vertex,
        reference,
      };
    },
  );
});

// A quarter chunk spans 16.5 base columns. Every perimeter segment must
// have an opposite ocean edge and an identical animated horizon substitute.
const checkPerimeter = (size: number) => {
  const model = fixture(size);
  const field = model.heightfield;
  const wet = buildWorldGltfBundle({
    ...model,
    heightfield: {
      ...field,
      oceanFloor: -300,
      heights: field.heights.map(() => -12),
      waterLevel: field.waterLevel.map(() => 0.88),
    },
  });
  const horizon = decode(wet.horizonGlbBytes, '_horizon_water', 8400);
  assert.equal(wet.chunks.length, 4);
  const parts = wet.chunks.map((chunk) =>
    [0, 1, 2].map((lod) => {
      const part = decode(chunk.glbBytes, `_LOD${lod}_water`, size);
      for (const [k, e] of part.rim) {
        const pair = horizon.edges.get(k);
        assert.ok(pair && pair.length === 2, k);
        compare(
          e,
          pair.find(([a]) => key(a) === key(e[0]))!,
        );
      }
      return part;
    }),
  );
  checkSwaps(field, horizon, parts);
};
checkPerimeter(66);
