import assert from 'node:assert/strict';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import { optionalLinearVertexColors } from '../../src/textures/vertexColor';
type WeldMeshInput = Parameters<typeof weldPrimitiveGeometry>[0];
import { weldPrimitiveGeometry } from '../../src/export/targets/gltf/mesh/weld';

const makeUnindexedCube = (): WeldMeshInput => {
  const faces: readonly {
    n: [number, number, number];
    corners: [number, number, number][];
  }[] = [
    {
      n: [0, 0, -1],
      corners: [
        [1, 0, 0],
        [0, 0, 0],
        [0, 1, 0],
        [1, 1, 0],
      ],
    },
    {
      n: [0, 0, 1],
      corners: [
        [0, 0, 1],
        [1, 0, 1],
        [1, 1, 1],
        [0, 1, 1],
      ],
    },
    {
      n: [1, 0, 0],
      corners: [
        [1, 0, 1],
        [1, 0, 0],
        [1, 1, 0],
        [1, 1, 1],
      ],
    },
    {
      n: [-1, 0, 0],
      corners: [
        [0, 0, 0],
        [0, 0, 1],
        [0, 1, 1],
        [0, 1, 0],
      ],
    },
    {
      n: [0, 1, 0],
      corners: [
        [0, 1, 1],
        [1, 1, 1],
        [1, 1, 0],
        [0, 1, 0],
      ],
    },
    {
      n: [0, -1, 0],
      corners: [
        [0, 0, 0],
        [1, 0, 0],
        [1, 0, 1],
        [0, 0, 1],
      ],
    },
  ];
  const quadUvs: readonly [number, number][] = [
    [0, 1],
    [1, 1],
    [1, 0],
    [0, 0],
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  let v = 0;
  for (const face of faces) {
    for (const tri of [
      [0, 1, 2],
      [0, 2, 3],
    ] as const) {
      for (const cIdx of tri) {
        const p = face.corners[cIdx]!;
        const uv = quadUvs[cIdx]!;
        positions.push(p[0], p[1], p[2]);
        normals.push(face.n[0], face.n[1], face.n[2]);
        uvs.push(uv[0], uv[1]);
        colors.push(0.8, 0.7, 0.6);
        indices.push(v++);
      }
    }
  }
  return { positions, normals, uvs, colors, indices };
};

const makeVoxelSlabGrid = (nx: number, nz: number): WeldMeshInput => {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  let base = 0;
  for (let z = 0; z < nz; z += 1) {
    for (let x = 0; x < nx; x += 1) {
      // Adjacent coplanar tiles sharing corner vertices with constant face UV/color on top face
      positions.push(x, 1, z + 1, x + 1, 1, z + 1, x + 1, 1, z, x, 1, z);
      for (let k = 0; k < 4; k += 1) {
        normals.push(0, 1, 0);
        uvs.push(0.5, 0.5);
        colors.push(0.9, 0.85, 0.8, 1);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      base += 4;
    }
  }
  return { positions, normals, uvs, colors, indices };
};

const assertTrianglesBitIdentical = (
  before: WeldMeshInput,
  after: ReturnType<typeof weldPrimitiveGeometry>,
): void => {
  assert.equal(after.indices.length, before.indices.length - after.removedDegenerateTriangles * 3);
  const colorStride = before.colors ? before.colors.length / (before.positions.length / 3) : 0;
  const jointStride = before.joints ? before.joints.length / (before.positions.length / 3) : 0;
  let outTri = 0;
  for (let t = 0; t < before.indices.length; t += 3) {
    const bIdx = [before.indices[t]!, before.indices[t + 1]!, before.indices[t + 2]!];
    if (bIdx[0] === bIdx[1] || bIdx[1] === bIdx[2] || bIdx[2] === bIdx[0]) continue;
    const aIdx = [
      after.indices[outTri * 3]!,
      after.indices[outTri * 3 + 1]!,
      after.indices[outTri * 3 + 2]!,
    ];
    outTri += 1;
    for (let c = 0; c < 3; c += 1) {
      const bi = bIdx[c]!;
      const ai = aIdx[c]!;
      for (let k = 0; k < 3; k += 1) {
        assert.equal(after.positions[ai * 3 + k], before.positions[bi * 3 + k]);
        assert.equal(after.normals[ai * 3 + k], before.normals[bi * 3 + k]);
      }
      if (before.uvs && after.uvs) {
        for (let k = 0; k < 2; k += 1) assert.equal(after.uvs[ai * 2 + k], before.uvs[bi * 2 + k]);
      }
      if (before.colors && after.colors && colorStride > 0) {
        for (let k = 0; k < colorStride; k += 1) {
          assert.equal(after.colors[ai * colorStride + k], before.colors[bi * colorStride + k]);
        }
      }
      if (before.tangents && after.tangents) {
        for (let k = 0; k < 4; k += 1) {
          assert.equal(after.tangents[ai * 4 + k], before.tangents[bi * 4 + k]);
        }
      }
      if (before.joints && after.joints && jointStride > 0) {
        for (let k = 0; k < jointStride; k += 1) {
          assert.equal(after.joints[ai * jointStride + k], before.joints[bi * jointStride + k]);
        }
      }
      if (before.weights && after.weights) {
        for (let k = 0; k < 4; k += 1) {
          assert.equal(after.weights[ai * 4 + k], before.weights[bi * 4 + k]);
        }
      }
    }
  }
};

const testBoxAndVoxelReductionAndBitParity = (): void => {
  // 1. Unindexed box: 36 vertices -> 24 vertices (33.3% reduction)
  const cube = makeUnindexedCube();
  const weldedCube = weldPrimitiveGeometry(cube);
  const cubeReduction =
    ((weldedCube.vertexCountBefore - weldedCube.vertexCountAfter) / weldedCube.vertexCountBefore) *
    100;
  assert.equal(weldedCube.vertexCountBefore, 36);
  assert.equal(weldedCube.vertexCountAfter, 24);
  assert.ok(cubeReduction >= 20 && cubeReduction <= 40, `Expected 20-40%, got ${cubeReduction}%`);
  assert.ok(weldedCube.indices instanceof Uint16Array);
  assertTrianglesBitIdentical(cube, weldedCube);

  // 2. 2-tile coplanar voxel strip: 8 vertices -> 6 vertices (25% reduction)
  const strip = makeVoxelSlabGrid(2, 1);
  const weldedStrip = weldPrimitiveGeometry(strip);
  const stripReduction =
    ((weldedStrip.vertexCountBefore - weldedStrip.vertexCountAfter) /
      weldedStrip.vertexCountBefore) *
    100;
  assert.equal(weldedStrip.vertexCountBefore, 8);
  assert.equal(weldedStrip.vertexCountAfter, 6);
  assert.ok(stripReduction >= 20 && stripReduction <= 40);
  assertTrianglesBitIdentical(strip, weldedStrip);
};

const testAttributeDiscriminationAndTangentParity = (): void => {
  // Two triangles sharing all 3 positions, differing in one attribute at a time.
  const base: WeldMeshInput = {
    positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    colors: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    tangents: [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
    joints: [0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0],
    weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    indices: [0, 1, 2, 3, 4, 5],
  };
  assert.equal(weldPrimitiveGeometry(base).vertexCountAfter, 3, 'Identical vertices weld 6 -> 3');

  // Opposite tangent parity (w = -1 vs +1) must NOT merge!
  const tangentsDiff = Array.from(base.tangents!);
  tangentsDiff[3 * 4 + 3] = -1;
  const resParity = weldPrimitiveGeometry({ ...base, tangents: tangentsDiff });
  assert.equal(resParity.vertexCountAfter, 4, 'Opposite tangent parity w=-1 must stay unmerged');
  assertTrianglesBitIdentical({ ...base, tangents: tangentsDiff }, resParity);

  // Different joint or weight must NOT merge!
  const jointsDiff = Array.from(base.joints!);
  jointsDiff[3 * 4] = 5;
  assert.equal(weldPrimitiveGeometry({ ...base, joints: jointsDiff }).vertexCountAfter, 4);

  const weightsDiff = Array.from(base.weights!);
  weightsDiff[3 * 4] = 0.5;
  weightsDiff[3 * 4 + 1] = 0.5;
  assert.equal(weldPrimitiveGeometry({ ...base, weights: weightsDiff }).vertexCountAfter, 4);

  // Different normal / UV / color must NOT merge!
  const uvsDiff = Array.from(base.uvs!);
  uvsDiff[3 * 2] = 0.25;
  assert.equal(weldPrimitiveGeometry({ ...base, uvs: uvsDiff }).vertexCountAfter, 4);

  const colorsDiff = Array.from(base.colors!);
  colorsDiff[3 * 3] = 0.5;
  assert.equal(weldPrimitiveGeometry({ ...base, colors: colorsDiff }).vertexCountAfter, 4);
};

const testDegenerateTrianglesAndUint32IndexCompat = (): void => {
  // Topological + post-weld degenerates + unused vertex cleanup
  const mesh: WeldMeshInput = {
    positions: [
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0, // valid tri
      0,
      0,
      0, // duplicate of v0 -> causes post-weld degenerate (0, 3, 1)
      9,
      9,
      9, // only used by topological degenerate (4, 4, 1) -> must be dropped
    ],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    indices: [0, 0, 1, 0, 3, 1, 0, 1, 2, 4, 4, 1],
  };
  const res = weldPrimitiveGeometry(mesh);
  assert.equal(res.removedDegenerateTriangles, 3);
  assert.equal(res.triangleCountBefore, 4);
  assert.equal(res.triangleCountAfter, 1);
  assert.equal(res.vertexCountAfter, 3);
  assert.deepEqual(Array.from(res.indices), [0, 1, 2]);

  // > 65535 unique vertices must emit Uint32Array indices; <= 65535 emits Uint16Array.
  const largeVertCount = 65540;
  const positions = new Float64Array(largeVertCount * 3);
  const normals = new Float64Array(largeVertCount * 3);
  const indices = new Uint32Array(largeVertCount * 3);
  for (let i = 0; i < largeVertCount; i += 1) {
    positions[i * 3] = i;
    normals[i * 3 + 2] = 1;
    indices[i * 3] = i;
    indices[i * 3 + 1] = (i + 1) % largeVertCount;
    indices[i * 3 + 2] = (i + 2) % largeVertCount;
  }
  const largeRes = weldPrimitiveGeometry({ positions, normals, indices });
  assert.equal(largeRes.vertexCountAfter, largeVertCount);
  assert.strictEqual(largeRes.positions, positions);
  assert.strictEqual(largeRes.normals, normals);
  assert.strictEqual(largeRes.indices, indices);
  assert.ok(largeRes.indices instanceof Uint32Array, 'Expected Uint32Array above 65535 vertices');
};

const testUnchangedMeshReusesInputStreams = (): void => {
  const input: WeldMeshInput = {
    positions: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
    normals: new Float64Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float64Array([0, 0, 1, 0, 0, 1, 1, 1]),
    uv1: new Float64Array([0, 0, 0.5, 0, 0, 0.5, 0.5, 0.5]),
    waterDepth: new Float64Array([0.1, 0.2, 0.3, 0.4]),
    waterCascade: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]),
    skyAccess: new Float64Array([0.9, 0.8, 0.7, 0.6]),
    colors: new Float64Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1]),
    tangents: new Float64Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    joints: new Uint32Array([0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0]),
    weights: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    indices: new Uint16Array([0, 2, 1, 1, 2, 3]),
  };
  const res = weldPrimitiveGeometry(input);
  assert.equal(res.vertexCountBefore, 4);
  assert.equal(res.vertexCountAfter, 4);
  assert.equal(res.triangleCountBefore, 2);
  assert.equal(res.triangleCountAfter, 2);
  assert.equal(res.removedDegenerateTriangles, 0);
  assert.strictEqual(res.positions, input.positions);
  assert.strictEqual(res.normals, input.normals);
  assert.strictEqual(res.uvs, input.uvs);
  assert.strictEqual(res.uv1, input.uv1);
  assert.strictEqual(res.waterDepth, input.waterDepth);
  assert.strictEqual(res.waterCascade, input.waterCascade);
  assert.strictEqual(res.skyAccess, input.skyAccess);
  assert.strictEqual(res.colors, input.colors);
  assert.strictEqual(res.tangents, input.tangents);
  assert.strictEqual(res.joints, input.joints);
  assert.strictEqual(res.weights, input.weights);
  assert.strictEqual(res.indices, input.indices);

  const prim = weldPrimitiveGeometry({
    ...input,
    material: 3,
    sourceNodeId: 'quad',
  });
  assert.equal(prim.material, 3);
  assert.equal(prim.sourceNodeId, 'quad');
  assert.strictEqual(prim.positions, input.positions);
  assert.strictEqual(prim.indices, input.indices);
};

const testUnchangedFastPathBoundaries = (): void => {
  const quadPos = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const quadNrm = new Float64Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const quadUvs = new Float64Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const quadIdx = new Uint16Array([0, 2, 1, 1, 2, 3]);

  // Unused unique vertex must still compact rather than reuse.
  const unusedPos = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 5, 5]);
  const unusedNrm = new Float64Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const unusedIdx = new Uint16Array([0, 1, 2]);
  const unusedRes = weldPrimitiveGeometry({
    positions: unusedPos,
    normals: unusedNrm,
    indices: unusedIdx,
  });
  assert.equal(unusedRes.vertexCountAfter, 3);
  assert.notStrictEqual(unusedRes.positions, unusedPos);
  assert.notStrictEqual(unusedRes.indices, unusedIdx);

  // Degenerate triangle on unique vertices must still strip rather than reuse.
  const degenIdx = new Uint16Array([0, 1, 2, 1, 2, 3, 0, 0, 1]);
  const degenRes = weldPrimitiveGeometry({
    positions: quadPos,
    normals: quadNrm,
    indices: degenIdx,
  });
  assert.equal(degenRes.removedDegenerateTriangles, 1);
  assert.equal(degenRes.triangleCountAfter, 2);
  assert.notStrictEqual(degenRes.indices, degenIdx);

  // Out-of-bounds and fractional indices on unique meshes must still throw.
  assert.throws(
    () =>
      weldPrimitiveGeometry({
        positions: quadPos,
        normals: quadNrm,
        indices: [0, 1, 4],
      }),
    /out of vertex bounds/,
  );
  assert.throws(
    () =>
      weldPrimitiveGeometry({
        positions: unusedPos.subarray(0, 9),
        normals: unusedNrm.subarray(0, 9),
        indices: [0, 1, 2, 0.25, 1.25, 2],
      }),
    /out of vertex bounds/,
  );

  // End-to-end compileGltfPrimitive with unchanged mesh emits identical vertex/index counts.
  const writer = new GltfBinaryWriter();
  const compiled = compileGltfPrimitive(writer, quadPos, quadNrm, quadUvs, undefined, 1, quadIdx);
  assert.equal(writer.state.accessors[compiled.attributes.POSITION]?.count, 4);
  assert.equal(writer.state.accessors[compiled.indices!]?.count, 6);
};

const testPrimitiveMetadataDeterminismAndPerformance = (): void => {
  const cube = makeUnindexedCube();
  const primA = weldPrimitiveGeometry({
    ...cube,
    material: 2,
    sourceNodeId: 'body',
  });
  const primB = weldPrimitiveGeometry({
    ...cube,
    material: 2,
    sourceNodeId: 'body',
  });
  assert.equal(primA.material, 2);
  assert.equal(primA.sourceNodeId, 'body');
  assert.deepEqual(primA, primB, 'Welder output must be byte-deterministic');

  // Verify compatibility with GltfBinaryWriter / compileGltfPrimitive (wired welder compacts 36 -> 24)
  const writer = new GltfBinaryWriter();
  const compiled = compileGltfPrimitive(
    writer,
    cube.positions,
    cube.normals,
    cube.uvs,
    undefined,
    2,
    cube.indices,
    optionalLinearVertexColors(cube.colors, 3),
  );
  assert.equal(compiled.material, 2);
  assert.equal(writer.state.accessors[compiled.attributes.POSITION]?.count, 24);
  assert.equal(writer.state.accessors[compiled.indices!]?.count, 36);

  // Benchmark: 1,000 unindexed cubes = 36,000 vertices, 12,000 triangles
  const cubeCount = 1000;
  const pos = new Float64Array(cubeCount * 36 * 3);
  const nrm = new Float64Array(cubeCount * 36 * 3);
  const uvs = new Float64Array(cubeCount * 36 * 2);
  const idx = new Uint32Array(cubeCount * 36);
  for (let c = 0; c < cubeCount; c += 1) {
    const ox = c * 2;
    const vOff = c * 36;
    for (let i = 0; i < 36; i += 1) {
      pos[(vOff + i) * 3] = cube.positions[i * 3]! + ox;
      pos[(vOff + i) * 3 + 1] = cube.positions[i * 3 + 1]!;
      pos[(vOff + i) * 3 + 2] = cube.positions[i * 3 + 2]!;
      nrm[(vOff + i) * 3] = cube.normals[i * 3]!;
      nrm[(vOff + i) * 3 + 1] = cube.normals[i * 3 + 1]!;
      nrm[(vOff + i) * 3 + 2] = cube.normals[i * 3 + 2]!;
      uvs[(vOff + i) * 2] = cube.uvs![i * 2]!;
      uvs[(vOff + i) * 2 + 1] = cube.uvs![i * 2 + 1]!;
      idx[vOff + i] = vOff + cube.indices[i]!;
    }
  }
  const t0 = performance.now();
  const bench = weldPrimitiveGeometry({
    positions: pos,
    normals: nrm,
    uvs,
    indices: idx,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(bench.vertexCountAfter, 24000);
  assert.ok(elapsedMs < 500, `Expected fast hash weld < 500ms, got ${elapsedMs.toFixed(1)}ms`);

  // Collision-resistance regression: 32,768 distinct half-unit lattice positions in [0, 15.5]^3
  // whose IEEE-754 mantissa differences sit in the high 32-bit word must avalanche across buckets.
  const latticeN = 32;
  const latticeVerts = latticeN * latticeN * latticeN;
  const latPos = new Float64Array(latticeVerts * 3);
  const latNrm = new Float64Array(latticeVerts * 3);
  const latIdx = new Uint32Array(latticeVerts * 3);
  let lv = 0;
  for (let z = 0; z < latticeN; z += 1) {
    for (let y = 0; y < latticeN; y += 1) {
      for (let x = 0; x < latticeN; x += 1) {
        latPos[lv * 3] = x * 0.5;
        latPos[lv * 3 + 1] = y * 0.5;
        latPos[lv * 3 + 2] = z * 0.5;
        latNrm[lv * 3 + 1] = 1;
        latIdx[lv * 3] = lv;
        latIdx[lv * 3 + 1] = (lv + 1) % latticeVerts;
        latIdx[lv * 3 + 2] = (lv + 2) % latticeVerts;
        lv += 1;
      }
    }
  }
  const latT0 = performance.now();
  const latRes = weldPrimitiveGeometry({
    positions: latPos,
    normals: latNrm,
    indices: latIdx,
  });
  const latMs = performance.now() - latT0;
  assert.equal(latRes.vertexCountAfter, latticeVerts);
  assert.ok(latMs < 250, `Expected half-unit lattice avalanche < 250ms, got ${latMs.toFixed(1)}ms`);
};

testBoxAndVoxelReductionAndBitParity();
testAttributeDiscriminationAndTangentParity();
testDegenerateTrianglesAndUint32IndexCompat();
testUnchangedMeshReusesInputStreams();
testUnchangedFastPathBoundaries();
testPrimitiveMetadataDeterminismAndPerformance();
console.log('ashfox glTF fast hash vertex weld tests ok');
