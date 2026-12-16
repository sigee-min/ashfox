import assert from 'node:assert/strict';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { generateAllRuntimeSdks } from '../../src/sdk';
import { WORLD_FLORA_VERT_BODY } from '../../src/exports/worldSdk';
import { compileTestWorld } from '../support/world';
import { decodePrimitive, parseGlb } from './blockglb';

const MEADOW_SOURCE = `ashfox 1
world flora_sway_probe {
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 23;
    hydrology { rivers = 2; lakes = true; }
  }
  region meadow {
    landform = basin;
    at = (0, 0);
    radius = 78;
    elevation = 24;
    climate = temperate;
    blend = 14;
  }
}`;

const fract = (x: number): number => x - Math.floor(x);

const simulateCantileverVertex = (
  localPos: readonly [number, number, number],
  uv1: readonly [number, number],
  floraM: readonly [
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number],
  ],
  uFloraTime: number,
  uFloraAmp: number,
  uFloraFreq: number,
): readonly [number, number, number] => {
  let [tx, ty, tz] = localPos;
  const tSway = uv1[1];
  if (tSway > 0) {
    const hPacked = Math.floor(uv1[0]);
    const phase01 = uv1[0] - hPacked;
    const bladeH = Math.max(0.15, hPacked * 0.015625);
    const instPhase = fract(floraM[3][0] * 0.11 + floraM[3][2] * 0.08);
    const rootPhase = fract(phase01 + instPhase) * 6.2831853;
    const tWind = uFloraTime * uFloraFreq;
    const gust =
      (0.32 + 0.68 * Math.sin(tWind + rootPhase)) *
      (0.72 + 0.28 * Math.sin(tWind * 0.41 + rootPhase * 1.7));
    const flutter = 0.24 * Math.sin(tWind * 1.73 + rootPhase * 3.17);
    const bendW = tSway * tSway;
    const yArm = bladeH * tSway;
    const rawX = (0.82 * gust - 0.57 * flutter) * (uFloraAmp * bladeH * bendW);
    const rawZ = (0.57 * gust + 0.82 * flutter) * (uFloraAmp * bladeH * bendW);
    const maxHoriz = 0.34 * yArm;
    const rawLen = Math.hypot(rawX, rawZ);
    const scale = maxHoriz / (maxHoriz + rawLen);
    const dispX = rawX * scale;
    const dispZ = rawZ * scale;
    const dyWorld = -yArm + Math.sqrt(Math.max(0, yArm * yArm - (dispX * dispX + dispZ * dispZ)));
    const c0 = floraM[0];
    const c1 = floraM[1];
    const c2 = floraM[2];
    const dot = (c: readonly [number, number, number, number]) =>
      dispX * c[0] + dyWorld * c[1] + dispZ * c[2];
    tx += dot(c0) / Math.max(1e-8, c0[0] * c0[0] + c0[1] * c0[1] + c0[2] * c0[2]);
    ty += dot(c1) / Math.max(1e-8, c1[0] * c1[0] + c1[1] * c1[1] + c1[2] * c1[2]);
    tz += dot(c2) / Math.max(1e-8, c2[0] * c2[0] + c2[1] * c2[1] + c2[2] * c2[2]);
  }
  return [
    floraM[0][0] * tx + floraM[1][0] * ty + floraM[2][0] * tz + floraM[3][0],
    floraM[0][1] * tx + floraM[1][1] * ty + floraM[2][1] * tz + floraM[3][1],
    floraM[0][2] * tx + floraM[1][2] * ty + floraM[2][2] * tz + floraM[3][2],
  ];
};

const verifyGroundFloraInvariants = (): void => {
  const product = compileTestWorld(parseWorldSource(MEADOW_SOURCE, 'flora_sway.ashfox'));
  const bundle = buildWorldGltfBundle(product);
  const crossAnglesDeg = new Set<number>();
  let checkedCrossPlants = 0;
  let checkedDoublePlants = 0;
  let checkedFlowerbeds = 0;

  for (const chunk of bundle.chunks) {
    const { doc, bin } = parseGlb(chunk.glbBytes);
    const lod0 = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD0`);
    const floraNode = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD0_flora`);
    if (!lod0 || !floraNode) continue;

    const floraMat = doc.materials![doc.meshes![floraNode.mesh!]!.primitives[0]!.material!]! as {
      extras?: {
        ashfoxFlora?: { swayAmplitude?: number; swayFrequency?: number };
      };
    };
    assert.equal(floraMat.extras?.ashfoxFlora?.swayAmplitude, 0.09);
    assert.equal(floraMat.extras?.ashfoxFlora?.swayFrequency, 1.45);

    const mesh = decodePrimitive(
      doc,
      bin,
      {
        ...floraNode,
        translation: lod0.translation,
        scale: lod0.scale,
      } as Parameters<typeof decodePrimitive>[2],
      0,
    );
    const vCount = mesh.positions.length / 3;
    const adj: number[][] = Array.from({ length: vCount }, () => []);
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const [a, b, c] = [mesh.indices[i]!, mesh.indices[i + 1]!, mesh.indices[i + 2]!];
      adj[a]!.push(b, c);
      adj[b]!.push(a, c);
      adj[c]!.push(a, b);
    }
    const visited = new Uint8Array(vCount);
    const rootBuckets = new Map<string, number[]>();
    for (let start = 0; start < vCount; start += 1) {
      if (visited[start]) continue;
      const comp: number[] = [];
      const queue = [start];
      visited[start] = 1;
      while (queue.length > 0) {
        const cur = queue.pop()!;
        comp.push(cur);
        for (const nxt of adj[cur]!) {
          if (!visited[nxt]) {
            visited[nxt] = 1;
            queue.push(nxt);
          }
        }
      }
      assert.equal(comp.length, 4, `flora card must be 4-vertex quad (got ${comp.length})`);
      const refUv1X = mesh.uv1[comp[0]! * 2]!;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const v of comp) {
        assert.equal(mesh.uv1[v * 2]!, refUv1X, 'card vertices must share exact uv1.x');
        const [px, py, pz] = [
          mesh.positions[v * 3]!,
          mesh.positions[v * 3 + 1]!,
          mesh.positions[v * 3 + 2]!,
        ];
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
        minZ = Math.min(minZ, pz);
        maxZ = Math.max(maxZ, pz);
      }
      const rootKey = `${Math.round((minX + maxX) * 0.5 * 100)}:${Math.round((minZ + maxZ) * 0.5 * 100)}`;
      const bucket = rootBuckets.get(rootKey) ?? [];
      bucket.push(refUv1X);
      rootBuckets.set(rootKey, bucket);

      if (maxY - minY < 0.05) {
        checkedFlowerbeds += 1;
        for (const v of comp) {
          assert.equal(mesh.uv1[v * 2 + 1], 0, 'flowerbed quad must have uv1.y = 0');
          assert.ok(mesh.normals[v * 3 + 1]! > 0.99, 'flowerbed quad has upward normal');
        }
        continue;
      }

      // Strictly upright cross quad (zero lean): bottom & top vertices share exact XZ pairs.
      const midY = (minY + maxY) * 0.5;
      const bots = comp.filter((v) => mesh.positions[v * 3 + 1]! < midY);
      const tops = comp.filter((v) => mesh.positions[v * 3 + 1]! >= midY);
      assert.equal(bots.length, 2);
      assert.equal(tops.length, 2);
      for (const b of bots) {
        const matched = tops.some(
          (t) =>
            Math.hypot(
              mesh.positions[t * 3]! - mesh.positions[b * 3]!,
              mesh.positions[t * 3 + 2]! - mesh.positions[b * 3 + 2]!,
            ) < 0.02,
        );
        assert.ok(matched, 'upright X-Cross quad must have zero lean');
      }
      const dx = mesh.positions[bots[1]! * 3]! - mesh.positions[bots[0]! * 3]!;
      const dz = mesh.positions[bots[1]! * 3 + 2]! - mesh.positions[bots[0]! * 3 + 2]!;
      let angDeg = (Math.atan2(dz, dx) * 180) / Math.PI;
      angDeg = ((angDeg % 180) + 180) % 180;
      const snapDeg = Math.round(angDeg);
      assert.ok(
        Math.abs(angDeg - 45) < 2 || Math.abs(angDeg - 135) < 2,
        `X-Cross must be 45° or 135° (got ${angDeg.toFixed(2)}°)`,
      );
      crossAnglesDeg.add(snapDeg);

      if (comp.some((v) => mesh.uv1[v * 2 + 1]! > 0)) {
        const hPacked = Math.floor(refUv1X);
        const phase01 = refUv1X - hPacked;
        assert.ok(hPacked >= 1, 'swaying flora must encode positive quantized height');
        assert.ok(phase01 >= 0.0005 && phase01 <= 0.9995, `phase01 out of guard: ${phase01}`);
        const bladeH = hPacked / 64;
        const ts = comp.map((v) => mesh.uv1[v * 2 + 1]!);
        const spanT = Math.max(...ts) - Math.min(...ts);
        assert.ok(
          Math.abs(bladeH * spanT - (maxY - minY)) < 0.03,
          `encoded height ${bladeH} * spanT ${spanT} vs ${maxY - minY}`,
        );
      }
    }
    for (const [, vals] of rootBuckets) {
      if (vals.length === 2) checkedCrossPlants += 1;
      else if (vals.length === 4) checkedDoublePlants += 1;
      else assert.equal(vals.length, 1, `unexpected quad count per plant: ${vals.length}`);
      for (const v of vals) {
        assert.equal(v, vals[0]!, 'all quads of one plant must share exact uv1.x');
      }
    }
  }
  assert.ok(
    checkedCrossPlants > 40,
    `expected >= 40 single cross plants, got ${checkedCrossPlants}`,
  );
  assert.ok(checkedDoublePlants > 0, `expected double-plant stacks, got ${checkedDoublePlants}`);
  assert.ok(checkedFlowerbeds > 0, `expected horizontal flowerbeds, got ${checkedFlowerbeds}`);
  assert.ok(
    crossAnglesDeg.has(45) && crossAnglesDeg.has(135),
    `expected 45° and 135° X-Cross planes (got ${[...crossAnglesDeg]})`,
  );
};

const verifyCanopySway = (): void => {
  const groveSrc = `ashfox 1
world canopy_sway_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/trees/silver_birch.ashfox" as silver_birch;
  import "../structures/trees/savanna_cypress.ashfox" as savanna_cypress;
  import "../structures/nature/shrub_hedge.ashfox" as shrub_hedge;
  terrain { size = 64u; chunk_size = 64u; seed = 17; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter oaks { asset = english_oak; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
  scatter pines { asset = scots_pine; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
  scatter birches { asset = silver_birch; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
  scatter palms { asset = savanna_cypress; biome = any; density = 0.2; min_spacing = 8; avoid = [settlements]; }
  scatter shrubs { asset = berry_bush; biome = any; density = 0.25; min_spacing = 6; avoid = []; }
}`;
  const prod = compileTestWorld(parseWorldSource(groveSrc, 'canopy_sway.ashfox'));
  const lod0 = buildVoxelRegionMesh(prod, -32, -32, 64, 1);
  const lod1 = buildVoxelRegionMesh(prod, -32, -32, 64, 2, {
    downsample: { mode: 'ceilMax', layerM: 2, baseStepM: 1 },
  });
  const lod2 = buildVoxelRegionMesh(prod, -32, -32, 64, 4, {
    downsample: { mode: 'ceilMax', layerM: 4, baseStepM: 1 },
  });
  assert.ok(lod0.leaves && lod1.leaves && lod2.leaves, 'LOD0/1/2 must emit voxel leaf blocks');
  assert.ok(
    lod0.leaves.indices.length > lod1.leaves.indices.length &&
      lod1.leaves.indices.length > lod2.leaves.indices.length,
    'leaf block tris must decrease strictly across LOD0 -> LOD1 -> LOD2',
  );
  for (const [tier, leaves] of [
    ['LOD0', lod0.leaves],
    ['LOD1', lod1.leaves],
    ['LOD2', lod2.leaves],
  ] as const) {
    const byExactPos = new Map<string, readonly [number, number]>();
    const byNearPos = new Map<string, readonly [number, number]>();
    let rootAnchored = 0;
    let swaying = 0;
    let maxSway = 0;
    for (let i = 0; i < leaves.uv1.length / 2; i += 1) {
      const x = leaves.uv1[i * 2]!;
      const y = leaves.uv1[i * 2 + 1]!;
      assert.equal(x, Math.floor(x), `${tier} leaf uv1.x must carry integer hQ (no phase01)`);
      assert.ok(x >= 0 && x <= 1024, `${tier} leaf uv1.x in [0, 1024], got ${x}`);
      assert.ok(y >= 0 && y <= 1, `${tier} leaf uv1.y in [0, 1], got ${y}`);
      if (y === 0) {
        assert.equal(x, 0, `${tier} root-anchored leaf vertex must encode [0, 0]`);
        rootAnchored += 1;
      } else {
        assert.ok(x >= 1, `${tier} swaying leaf vertex must encode hQ >= 1`);
        swaying += 1;
        maxSway = Math.max(maxSway, y);
      }
      const px = leaves.positions[i * 3]!;
      const py = leaves.positions[i * 3 + 1]!;
      const pz = leaves.positions[i * 3 + 2]!;
      const exactKey = `${Math.round(px * 1024)},${Math.round(py * 1024)},${Math.round(pz * 1024)}`;
      const prevExact = byExactPos.get(exactKey);
      if (prevExact) {
        assert.deepEqual(
          [x, y],
          prevExact,
          `${tier} coincident vertex ${exactKey} must have identical uv1`,
        );
      } else {
        byExactPos.set(exactKey, [x, y]);
      }
      const nearKey = `${Math.round(px * 16)},${Math.round(py * 16)},${Math.round(pz * 16)}`;
      const prevNear = byNearPos.get(nearKey);
      if (prevNear) {
        assert.ok(
          Math.abs(x - prevNear[0]) <= 4 && Math.abs(y - prevNear[1]) <= 0.02,
          `${tier} nearby cluster vertices in cell ${nearKey} must share continuous uv1 (${[x, y]} vs ${prevNear})`,
        );
      } else {
        byNearPos.set(nearKey, [x, y]);
      }
    }
    assert.ok(swaying > 0 && maxSway > 0.05, `${tier} crown vertices must sway`);
    if (tier === 'LOD0') {
      assert.ok(rootAnchored > 0, 'LOD0 ground-touching foliage must include root-anchored [0, 0]');
    }
  }
};

const verifyCantileverShaderMath = (): void => {
  const sx = 32;
  const sy = 12;
  const sz = 32;
  const floraM = [
    [sx, 0, 0, 17.25],
    [0, sy, 0, 4.5],
    [0, 0, sz, -23.75],
    [17.25, 4.5, -23.75, 1],
  ] as const;
  const bladeH = 1.25;
  const width = 0.9;
  const hQ = Math.round(bladeH * 64);
  const packedX = hQ + 0.371;
  const restRoot: readonly [number, number, number] = [0.2 / sx, 0, -0.1 / sz];
  const restTopL: readonly [number, number, number] = [
    (0.2 - width * 0.5) / sx,
    bladeH / sy,
    -0.1 / sz,
  ];
  const restTopR: readonly [number, number, number] = [
    (0.2 + width * 0.5) / sx,
    bladeH / sy,
    -0.1 / sz,
  ];
  const restTopC: readonly [number, number, number] = [0.2 / sx, bladeH / sy, -0.1 / sz];

  for (const amp of [0.14, 1.0]) {
    for (let t = 0; t <= 20; t += 0.5) {
      const pRoot = simulateCantileverVertex(restRoot, [packedX, 0], floraM, t, amp, 1.6);
      const pTip = simulateCantileverVertex(restTopC, [packedX, 1], floraM, t, amp, 1.6);
      const pL = simulateCantileverVertex(restTopL, [packedX, 1], floraM, t, amp, 1.6);
      const pR = simulateCantileverVertex(restTopR, [packedX, 1], floraM, t, amp, 1.6);
      const restTip = simulateCantileverVertex(restTopC, [packedX, 0], floraM, t, 0, 1.6);

      const horizDisp = Math.hypot(pTip[0] - restTip[0], pTip[2] - restTip[2]);
      assert.ok(
        horizDisp < 0.34 * bladeH + 1e-6,
        `tip disp ${horizDisp} exceeded 0.34*bladeH at amp=${amp}`,
      );
      const rootToTip = Math.hypot(pTip[0] - pRoot[0], pTip[1] - pRoot[1], pTip[2] - pRoot[2]);
      assert.ok(
        Math.abs(rootToTip - bladeH) < 1e-4,
        `arc length ${rootToTip} drifted from ${bladeH}`,
      );
      const topWidth = Math.hypot(pR[0] - pL[0], pR[1] - pL[1], pR[2] - pL[2]);
      assert.ok(Math.abs(topWidth - width) < 1e-5, `top width ${topWidth} stretched from ${width}`);
    }
  }
};

const verifyGodotFloraSun = (runtime: string): void => {
  const functions = runtime.split(/^\s*func /m);
  const body = (name: string) => functions.find((part) => part.startsWith(name + '(')) ?? '';
  const stage = body('_apply_atmosphere_stage');
  assert.match(stage, /_flora_sun_dir = _aerial_sun_dir[\s\S]*_push_aerial_params\(\)/);
  assert.match(body('_push_aerial_params'), /_flora_mats[\s\S]*_apply_aerial_params_to_mat\)/);
  assert.match(
    body('_apply_aerial_params_to_mat'),
    /sm\.set_shader_parameter\("sun_dir", _aerial_sun_dir\)/,
  );
  assert.match(body('_track_flora_mat'), /_track_shader\(mat, _flora_mats\)/);
  assert.match(body('_track_shader'), /mats\.append\(sm\)[\s\S]*_apply_aerial_params_to_mat\(sm\)/);
};

const verifySdkShaderParity = (): void => {
  assert.match(WORLD_FLORA_VERT_BODY, /ashfoxFloraWindDisp\(/);
  assert.match(WORLD_FLORA_VERT_BODY, /ashfoxFloraLocalDisp\(/);
  const sdks = generateAllRuntimeSdks(['world.demo']);
  const threeTs = sdks.three[0]!.content;
  const unitySh = sdks.unity.find((f) => f.fileName === 'AshfoxWorldFoliageMask.shader')!.content;
  const unityLeafSh = sdks.unity.find((f) => f.fileName === 'AshfoxWorldLeafBlock.shader')!.content;
  const unityCs = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const godotGd = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  assert.doesNotMatch(threeTs, /position\.x \* 0\.7 \+ position\.z \* 0\.5/);
  for (const shader of [threeTs, unitySh, unityLeafSh, godotGd]) {
    assert.match(shader, /ashfoxFoliageSample/);
    assert.match(shader, /ashfoxFoliageLevel/);
    assert.match(shader, /ashfoxFloraWindDisp/);
    assert.match(shader, /ashfoxFloraLocalDisp/);
    assert.match(shader, /floor\(uv1\.x\)/);
    assert.match(shader, /0\.34 \* yEff/);
    assert.doesNotMatch(shader, /@ashfox:foliage/);
  }
  assert.match(threeTs, /FOLIAGE_MAX_LOD = 4/);
  for (const shader of [unitySh, unityLeafSh, godotGd])
    assert.match(shader, /log2\(max\(footprint, 1\.0\)\), 4\.0/);
  assert.match(threeTs, /ashfoxBackDot/);
  assert.match(threeTs, /uSunDir/);
  assert.match(threeTs, /syncWorldFloraSunDir/);
  assert.match(threeTs, /__ashfoxFloraSunDir/);
  assert.match(threeTs, /customDepthMaterial/);
  assert.match(threeTs, /RGBADepthPacking/);
  assert.match(unitySh, /Shader "Ashfox\/WorldFoliageMask"/);
  assert.match(unitySh, /ashfoxFloraWindDisp\(v\.uv1/);
  assert.match(unitySh, /_AshfoxSunDir/);
  assert.match(unitySh, /backDot/);
  assert.match(unitySh, /"LightMode"="ForwardBase"/);
  assert.match(unitySh, /#pragma multi_compile_fwdbase/);
  assert.match(unitySh, /TRANSFER_SHADOW\(o\)/);
  assert.match(unitySh, /ambient \+ direct \* SHADOW_ATTENUATION\(i\)/);
  assert.doesNotMatch(unitySh, /ShadowCaster/);
  assert.match(unityLeafSh, /Shader "Ashfox\/WorldLeafBlock"/);
  assert.match(
    unityLeafSh,
    /#pragma surface surf Standard fullforwardshadows addshadow keepalpha vertex:vert finalcolor:ashfoxAerialFinal/,
  );
  assert.match(unityLeafSh, /_Cutoff \("Alpha Cutoff", Range\(0, 1\)\) = 0\.5/);
  assert.match(
    unityLeafSh,
    /if \(_ActorMaterial > 0\.5 \? _AlphaClip > 0\.5 : _IsOpaque < 0\.5\) clip\(c\.a - _Cutoff\);/,
  );
  assert.match(unityLeafSh, /_AshfoxSunDir/);
  assert.match(unityLeafSh, /backDot/);
  assert.match(unityLeafSh, /_BumpMap/);
  assert.match(unityLeafSh, /_MetallicGlossMap/);
  assert.match(unityLeafSh, /_Cull \("Cull", Float\) = 2/);
  assert.match(unityLeafSh, /Cull \[_Cull\]/);
  assert.match(unityLeafSh, /_IsOpaque/);
  assert.match(unityLeafSh, /ashfoxFloraWindDisp\(v\.texcoord1\.xy/);
  assert.match(unityCs, /Shader\.Find\("Ashfox\/WorldLeafBlock"\)/);
  assert.match(unityCs, /\(isLeafBlock \|\| isScatter\) \? leafSh : foliageSh/);
  assert.match(
    unityCs,
    /r\.shadowCastingMode = isGround \? UnityEngine\.Rendering\.ShadowCastingMode\.Off : UnityEngine\.Rendering\.ShadowCastingMode\.On;/,
  );
  assert.match(godotGd, /ashfoxFloraWindDisp\(UV2/);
  assert.match(godotGd, /ASHFOX_WORLD_SCATTER_SHADER/);
  assert.match(godotGd, /has_shadow_surface = has_shadow_surface or not is_ground_flora/);
  assert.match(godotGd, /set_surface_override_material/);
  assert.match(godotGd, /get_surface_count/);
  assert.match(godotGd, /sun_dir/);
  assert.match(godotGd, /_flora_sun_dir/);
  assert.match(godotGd, /_build_flora_shader_mat\([^)]*_flora_sun_dir\)/);
  verifyGodotFloraSun(godotGd);
  assert.match(godotGd, /BACKLIGHT/);
  assert.match(godotGd, /back_dot/);
};

verifyGroundFloraInvariants();
verifyCanopySway();
verifyCantileverShaderMath();
verifySdkShaderParity();
console.log('worldflorasway: scale-invariant, arc-length-preserving cantilever wind verified');
