import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { emitShaderCore } from '../../../../library/sdk/shader-core/emit';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import { SURFACE_CLASSES, SURFACE_TUNING } from '../../../../library/sdk/spec/surface';
import {
  ASHFOX_SURFACE_CLASS_COUNT,
  ASHFOX_SURFACE_CLASS_UNIFORMS,
  MAX_ASHFOX_SURFACE_LAYERS,
  WORLD_AERIAL_FRAG_PARS,
  bindWorldRootPom,
  injectAshfoxTerrainArrayShader,
  packTerrainSurfaceLayerUniforms,
  patchThreeTerrainArrayShaderSource,
  resolveAshfoxTerrainArray,
  terrainSurfaceClassIndex,
  terrainVariationToMask,
} from '../../../../library/sdk/three/adapters/v185';
import { generateAllRuntimeSdks } from '../../src';
import { atlasSlotIndex } from '../../src/export/targets/gltf/world/worldAtlas';
import { WORLD_SURFACE_LAYERS } from '../../src/export/targets/gltf/world/worldSurfaceLayers';

const CORE_DIR = path.resolve(__dirname, '../../../../library/sdk/shader-core');
const surfaceGlsl =
  `${emitShaderCore('noise', fs.readFileSync(path.join(CORE_DIR, 'noise.core.glsl'), 'utf8'), 'glsl')}\n` +
  emitShaderCore(
    'surface',
    fs.readFileSync(path.join(CORE_DIR, 'surface.core.glsl'), 'utf8'),
    'glsl',
  );
const kernelBody = (src: string, name: string): string => {
  const head = new RegExp(`\\b\\w+\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(src);
  assert.ok(head, `${name} declared`);
  let depth = 1;
  let end = head.index + head[0].length;
  for (; depth > 0; end += 1) depth += src[end] === '{' ? 1 : src[end] === '}' ? -1 : 0;
  return src.slice(head.index + head[0].length, end - 1);
};

const compileHash21 = (): ((x: number, y: number) => number) => {
  const noiseSrc = fs.readFileSync(path.join(CORE_DIR, 'noise.core.glsl'), 'utf8');
  const noise = kernelBody(noiseSrc, 'ashfoxHash21')
    .replace(
      /vec3 p3 = fract\(p\.xyx \* ([\d.]+)\);/,
      'let a = fract(f(x * f($1))), b = fract(f(y * f($1))), c = a;',
    )
    .replace(
      /p3 \+= dot\(p3, p3\.yzx \+ ([\d.]+)\);/,
      'const d = f(f(f(a * f(b + f($1))) + f(b * f(c + f($1)))) + f(c * f(a + f($1)))); a = f(a + d); b = f(b + d); c = f(c + d);',
    )
    .replace(/fract\(\(p3\.x \+ p3\.y\) \* p3\.z\)/, 'fract(f(f(a + b) * c))');
  return new Function(
    'x',
    'y',
    `const f = Math.fround; const fract = v => f(v - Math.floor(v)); ${noise}`,
  ) as (x: number, y: number) => number;
};

const hash21 = compileHash21();

const valueNoise = (x: number, y: number): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash21(ix, iy);
  const b = hash21(ix + 1, iy);
  const c = hash21(ix, iy + 1);
  const d = hash21(ix + 1, iy + 1);
  return (a + (b - a) * ux) * (1 - uy) + (c + (d - c) * ux) * uy;
};

const compileBlockHash = (): ((cell: readonly [number, number, number]) => number) => {
  const body = kernelBody(surfaceGlsl, 'ashfoxBlockHash')
    .replace(
      /uint\s+h\s*=\s*uint\(ashfoxHash21\(vec2\(float\(cell.x\), float\(cell.z\)\)\) \* ([\d.]+)\);/,
      'let h = (ashfoxHash21(cell[0], cell[2]) * $1) >>> 0;',
    )
    .replace(/uint\(cell\.x\) \* (\d+)u/g, 'Math.imul(cell[0], $1)')
    .replace(/uint\(cell\.y\) \* (\d+)u/g, 'Math.imul(cell[1], $1)')
    .replace(/uint\(cell\.z\) \* (\d+)u/g, 'Math.imul(cell[2], $1)')
    .replace(/\((h \^ \(h >> \d+u\))\) \* (\d+)u/g, 'Math.imul($1, $2)')
    .replace(/\b(\d+)u\b/g, '$1')
    .replace(/h >> /g, 'h >>> ')
    .replace(/return ([^;]+);/, 'return ($1) >>> 0;');
  return new Function('ashfoxHash21', 'cell', body).bind(null, hash21) as (
    cell: readonly [number, number, number],
  ) => number;
};

const compileUvKernels = () => {
  const linearBody = kernelBody(surfaceGlsl, 'ashfoxUvLinear')
    .replace(/\buint\s+(\w+)\s*=/g, 'let $1 =')
    .replace(/\bvec2\s+result\s*=\s*uv;/, 'let result = [uv[0], uv[1]];')
    .replace(/vec2\(([^,]+),\s*([^)]+)\)/g, '[$1, $2]')
    .replace(/\buv\.x\b/g, 'uv[0]')
    .replace(/\buv\.y\b/g, 'uv[1]')
    .replace(/\bresult\.x\b/g, 'result[0]')
    .replace(/\b(\d+)u\b/g, '$1');
  const uvLinear = new Function('uv', 'hash', 'mask', 'pivot', linearBody) as (
    uv: readonly [number, number],
    hash: number,
    mask: number,
    pivot: number,
  ) => readonly [number, number];
  const stochBody = kernelBody(surfaceGlsl, 'ashfoxStochasticUv')
    .replace(/\bvec2\s+result\s*=/, 'const result =')
    .replace(
      /result \+= vec2\(float\(\(hash >> 8u\) & 255u\), float\(\(hash >> 16u\) & 255u\)\) \/ 256\.0;/,
      'result[0] += ((hash >>> 8) & 255) / 256; result[1] += ((hash >>> 16) & 255) / 256;',
    )
    .replace(/\b(\d+)u\b/g, '$1');
  const stochUv = new Function('ashfoxUvLinear', 'uv', 'hash', 'mask', stochBody).bind(
    null,
    uvLinear,
  ) as (uv: readonly [number, number], hash: number, mask: number) => readonly [number, number];
  return { uvLinear, stochUv };
};

const macroVariation = (wx: number, wy: number, wz: number): readonly [number, number, number] => {
  const near =
    valueNoise(
      wx / SURFACE_TUNING.macroNearM + wy * 0.015,
      wz / SURFACE_TUNING.macroNearM + wy * 0.015,
    ) *
      2 -
    1;
  const far =
    valueNoise(wx / SURFACE_TUNING.macroFarM + 17.3, wz / SURFACE_TUNING.macroFarM + 9.1) * 2 - 1;
  const sig = Math.max(-1, Math.min(1, 0.65 * near + 0.35 * far));
  return [
    sig * SURFACE_TUNING.macroAlbedoAmp,
    sig * SURFACE_TUNING.macroHueAmp,
    -sig * SURFACE_TUNING.macroRoughnessAmp,
  ];
};

const blockHash = compileBlockHash();
const { uvLinear, stochUv } = compileUvKernels();

// 1. LOOK_QUALITY_TIERS exposes Phase A3 surface tier keys with exact spec budgets.
for (const [tier, variation, fade, clearcoat] of [
  ['ultra', true, 24, true],
  ['high', true, 16, true],
  ['balanced', true, 8, false],
  ['mobile', true, 0, false],
] as const) {
  const spec = LOOK_QUALITY_TIERS[tier as LookQualityTier];
  assert.equal(spec.surfaceVariation, variation, `${tier} surfaceVariation`);
  assert.equal(spec.surfaceDetailFadeM, fade, `${tier} surfaceDetailFadeM`);
  assert.equal(spec.surfaceClearcoat, clearcoat, `${tier} surfaceClearcoat`);
}

// 2. Surface class optical table and layer table packing match SURFACE_CLASSES & WORLD_SURFACE_LAYERS.
{
  assert.equal(ASHFOX_SURFACE_CLASS_UNIFORMS.length, ASHFOX_SURFACE_CLASS_COUNT);
  const classOrder = [
    'stone',
    'brick',
    'cobble',
    'plaster',
    'wood',
    'metal',
    'glass',
    'ceramic_tile',
    'soil',
    'foliage',
  ] as const;
  classOrder.forEach((id, idx) => {
    assert.equal(terrainSurfaceClassIndex(id), idx);
    const spec = SURFACE_CLASSES[id];
    const p = ASHFOX_SURFACE_CLASS_UNIFORMS[idx]!;
    assert.deepEqual(p.toArray(), [
      spec.f0 === 'albedo' ? -1 : spec.f0,
      spec.clearcoat,
      spec.clearcoatRoughness,
      spec.microRoughnessAmp,
    ]);
  });
  for (const [v, mask] of [
    ['none', 0],
    ['rot4', 1],
    ['mirror', 2],
    ['offset', 4],
  ] as const) {
    assert.equal(terrainVariationToMask(v), mask);
  }
  const packedLayers = packTerrainSurfaceLayerUniforms(WORLD_SURFACE_LAYERS);
  assert.equal(packedLayers.length, MAX_ASHFOX_SURFACE_LAYERS);
  const curb = atlasSlotIndex('curb_stone');
  for (const [slot, expected] of [
    ['cobble_road', [1, terrainSurfaceClassIndex('cobble'), -1, 2]],
    ['asphalt_road', [4, terrainSurfaceClassIndex('stone'), curb, 2]],
    ['sidewalk_paver', [2, terrainSurfaceClassIndex('ceramic_tile'), curb, 2]],
    ['asphalt_lane_dashed', [0, terrainSurfaceClassIndex('stone'), curb, 2]],
  ] as const) {
    assert.deepEqual(packedLayers[atlasSlotIndex(slot)]!.toArray(), [...expected]);
  }
  assert.deepEqual(packedLayers[WORLD_SURFACE_LAYERS.length]!.toArray(), [0, 0, -1, 0]);
}

// 3. MeshPhysicalMaterial upgrade, tier-gated clearcoat, once-per-world layer upload, and 1 program per tier.
{
  const makeAtlas = () => {
    const tex = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(180), 4, 4);
    tex.needsUpdate = true;
    return tex;
  };
  const arrMeta = {
    cols: 2,
    rows: 1,
    tilePx: 2,
    layerCount: 2,
    pomDepthM: [0.03, 0.03],
    layers: [
      {
        variation: 'rot4' as const,
        surfaceClass: 'cobble' as const,
        borderLayer: -1,
        connectClass: 2,
      },
      {
        variation: 'none' as const,
        surfaceClass: 'glass' as const,
        borderLayer: -1,
        connectClass: 4,
      },
    ],
  };

  const cacheKeys = new Set<string>();
  for (const tier of ['ultra', 'high', 'balanced', 'mobile'] as const) {
    const worldRoot = new THREE.Group();
    const chunkA = new THREE.Group();
    const chunkB = new THREE.Group();
    const matA = new THREE.MeshStandardMaterial({ name: 'world_terrain', map: makeAtlas() });
    const matB = new THREE.MeshStandardMaterial({ name: 'world_terrain', map: makeAtlas() });
    matA.userData.ashfoxTerrainArray = arrMeta;
    matB.userData.ashfoxTerrainArray = { ...arrMeta, layers: [...arrMeta.layers] };
    const meshA = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), matA);
    const meshB = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), matB);
    chunkA.add(meshA);
    chunkB.add(meshB);
    worldRoot.add(chunkA, chunkB);

    bindWorldRootPom(chunkA, worldRoot, { quality: tier });
    bindWorldRootPom(chunkB, worldRoot, { quality: tier });

    const physA = meshA.material as THREE.MeshPhysicalMaterial;
    const physB = meshB.material as THREE.MeshPhysicalMaterial;
    assert.ok(physA.isMeshPhysicalMaterial, `${tier} chunkA upgraded to MeshPhysicalMaterial`);
    assert.ok(physB.isMeshPhysicalMaterial, `${tier} chunkB upgraded to MeshPhysicalMaterial`);
    const expectedCoat = LOOK_QUALITY_TIERS[tier].surfaceClearcoat ? 1 : 0;
    assert.equal(physA.clearcoat, expectedCoat, `${tier} clearcoat matches tier spec`);
    assert.equal(physB.clearcoat, expectedCoat, `${tier} chunkB clearcoat matches tier spec`);

    const bundleA = resolveAshfoxTerrainArray(physA, worldRoot)!;
    const bundleB = resolveAshfoxTerrainArray(physB, worldRoot)!;
    assert.equal(
      bundleA.surfaceLayers,
      bundleB.surfaceLayers,
      `${tier} reuses single per-world packed layer uniform array`,
    );

    const key = physA.customProgramCacheKey();
    cacheKeys.add(key);
    assert.equal(physB.customProgramCacheKey(), key, `${tier} chunks share identical program key`);

    const fakeShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    injectAshfoxTerrainArrayShader(
      fakeShader as never,
      bundleA,
      undefined,
      LOOK_QUALITY_TIERS[tier],
    );
    assert.equal(fakeShader.uniforms.uAshfoxSurfaceLayers?.value, bundleA.surfaceLayers);
    assert.equal(fakeShader.uniforms.uAshfoxSurfaceClasses?.value, ASHFOX_SURFACE_CLASS_UNIFORMS);
  }
  assert.equal(cacheKeys.size, 4, 'strictly one program cache key per quality tier define set');
}

// 4. Single-pass arr_frag_setup, textureGrad everywhere, tier defines, F0/clearcoat, and noise guard.
{
  for (const tier of ['ultra', 'high', 'balanced', 'mobile'] as const) {
    const spec = LOOK_QUALITY_TIERS[tier];
    const patched = patchThreeTerrainArrayShaderSource(
      THREE.ShaderLib.physical.vertexShader,
      THREE.ShaderLib.physical.fragmentShader,
      undefined,
      spec,
    );
    const frag = patched.fragmentShader;
    const mainBody = frag.slice(frag.indexOf('void main()'));
    assert.match(
      frag,
      new RegExp(`#define ASHFOX_SURFACE_VARIATION ${spec.surfaceVariation ? 1 : 0}`),
    );
    assert.match(
      frag,
      new RegExp(`#define ASHFOX_SURFACE_DETAIL ${spec.surfaceDetailFadeM > 0 ? 1 : 0}`),
    );
    assert.match(
      frag,
      new RegExp(`#define ASHFOX_SURFACE_DETAIL_FADE_M ${spec.surfaceDetailFadeM}\\.0`),
    );

    for (const sym of [
      'ashfoxBlockHash(',
      'ashfoxStochasticUvGrad(',
      'ashfoxMacroVariation(',
      'ashfoxDetailNormal(',
    ]) {
      const count = mainBody.split(sym).length - 1;
      assert.equal(count, 1, `${tier} main() computes ${sym} strictly once (got ${count})`);
    }
    assert.doesNotMatch(
      frag,
      /\btexture(?:Lod)?\s*\(\s*uAshfoxTerrain(?:Base|Ormh|Norm)Arr\b/,
      'every terrain-array sample uses textureGrad with rotated untransformed derivatives',
    );
    assert.match(frag, /textureGrad\(uAshfoxTerrainBaseArr,[\s\S]*ashfoxUvGradX, ashfoxUvGradY\)/);
    assert.match(frag, /textureGrad\(uAshfoxTerrainOrmhArr,[\s\S]*ashfoxUvGradX, ashfoxUvGradY\)/);
    assert.match(frag, /textureGrad\(uAshfoxTerrainNormArr,[\s\S]*ashfoxUvGradX, ashfoxUvGradY\)/);
    assert.match(frag, /ashfoxClassOptics\.x \/ 0\.04/);
    assert.match(
      frag,
      /#ifdef USE_CLEARCOAT[\s\S]*material\.clearcoat = saturate\( ashfoxClassOptics\.y \);/,
    );

    // Verify aerial + terrain fragment composition guards ashfoxHash21 cleanly.
    const combined = `${WORLD_AERIAL_FRAG_PARS}\n${frag}`;
    const unguardedNoise = combined.split('// @ashfox:generated-start noise').length - 1;
    const guardedNoise = combined.split('#ifndef ASHFOX_SHARED_NOISE').length - 1;
    assert.equal(
      guardedNoise,
      unguardedNoise,
      'every noise block is guarded by ASHFOX_SHARED_NOISE',
    );
  }
}

// 5. AC (1) 64x64 flat field 1-block autocorrelation drops >= 60%, AC (2) derivative/normal continuity, AC (3) none identity.
{
  const blocks = 64;
  const sub = 4;
  const size = blocks * sub;
  const sampleTile = (u: number, v: number): number => {
    const fu = ((u % 1) + 1) % 1;
    const fv = ((v % 1) + 1) % 1;
    // Asymmetric cobble/mortar pattern with strong directional ramp + off-center highlight.
    const dx = fu - 0.25;
    const dy = fv - 0.72;
    return 0.45 * fu + 0.35 * (1 - fv) + 0.35 * Math.exp(-(dx * dx + dy * dy) / 0.04);
  };
  const renderField = (mask: number): Float64Array => {
    const img = new Float64Array(size * size);
    for (let bz = 0; bz < blocks; bz += 1) {
      for (let bx = 0; bx < blocks; bx += 1) {
        const hash = mask === 0 ? 0 : blockHash([bx, 0, bz]);
        for (let sz = 0; sz < sub; sz += 1) {
          for (let sx = 0; sx < sub; sx += 1) {
            const u = bx + (sx + 0.5) / sub;
            const v = bz + (sz + 0.5) / sub;
            const [su, sv] = mask === 0 ? [u, v] : stochUv([u, v], hash, mask);
            img[(bz * sub + sz) * size + (bx * sub + sx)] = sampleTile(su, sv);
          }
        }
      }
    }
    return img;
  };
  const autocorrLag = (img: Float64Array, lagX: number, lagY: number): number => {
    let mean = 0;
    for (let i = 0; i < img.length; i += 1) mean += img[i]!;
    mean /= img.length;
    let numSum = 0;
    let denA = 0;
    let denB = 0;
    for (let y = 0; y < size - lagY; y += 1) {
      for (let x = 0; x < size - lagX; x += 1) {
        const a = img[y * size + x]! - mean;
        const b = img[(y + lagY) * size + (x + lagX)]! - mean;
        numSum += a * b;
        denA += a * a;
        denB += b * b;
      }
    }
    return numSum / Math.sqrt(Math.max(denA * denB, 1e-12));
  };

  const baseField = renderField(0);
  const basePeak = Math.max(
    Math.abs(autocorrLag(baseField, sub, 0)),
    Math.abs(autocorrLag(baseField, 0, sub)),
  );
  assert.ok(basePeak > 0.99, `base 1-block autocorrelation peak should be ~1.0 (got ${basePeak})`);

  for (const [label, mask] of [
    ['rot4', 1],
    ['offset', 4],
  ] as const) {
    const varied = renderField(mask);
    const peak = Math.max(
      Math.abs(autocorrLag(varied, sub, 0)),
      Math.abs(autocorrLag(varied, 0, sub)),
    );
    const drop = 1 - peak / basePeak;
    assert.ok(
      drop >= 0.6,
      `${label} 1-block autocorrelation peak must drop >= 60% (base=${basePeak.toFixed(3)}, varied=${peak.toFixed(3)}, drop=${(drop * 100).toFixed(1)}%)`,
    );
  }

  // AC (2): Rotated derivatives preserve metric (zero mip seam) & rotated TBN matches true surface normal for all 8 transforms.
  const dx = [0.037, -0.011] as const;
  const dy = [0.014, 0.049] as const;
  const [baseLenX, baseLenY, baseDot] = [
    Math.hypot(dx[0], dx[1]),
    Math.hypot(dy[0], dy[1]),
    dx[0] * dy[0] + dx[1] * dy[1],
  ];
  const [rampA, rampB, eps] = [0.6, -0.35, 1e-4];
  for (let turn = 0; turn < 4; turn += 1) {
    for (const mirrorBit of [0, 4]) {
      const hash = turn | mirrorBit;
      const gx = uvLinear(dx, hash, 3, 0);
      const gy = uvLinear(dy, hash, 3, 0);
      assert.ok(Math.abs(Math.hypot(gx[0], gx[1]) - baseLenX) < 1e-12);
      assert.ok(Math.abs(Math.hypot(gy[0], gy[1]) - baseLenY) < 1e-12);
      assert.ok(Math.abs(gx[0] * gy[0] + gx[1] * gy[1] - baseDot) < 1e-12);
      const uAxis = uvLinear([1, 0], hash, 3, 0);
      const vAxis = uvLinear([0, 1], hash, 3, 0);
      const evalH = (u: number, v: number): number => {
        const [su, sv] = stochUv([u, v], hash, 3);
        return rampA * su + rampB * sv;
      };
      const trueNx = -(evalH(0.5 + eps, 0.5) - evalH(0.5 - eps, 0.5)) / (2 * eps);
      const trueNy = -(evalH(0.5, 0.5 + eps) - evalH(0.5, 0.5 - eps)) / (2 * eps);
      assert.ok(Math.abs(-rampA * uAxis[0] - rampB * uAxis[1] - trueNx) < 1e-8);
      assert.ok(Math.abs(-rampA * vAxis[0] - rampB * vAxis[1] - trueNy) < 1e-8);
    }
  }

  // AC (3): variation=none (mask=0) is bit-for-bit identity on UV and derivatives.
  const uvSample = [3.27, 7.81] as const;
  assert.deepEqual(stochUv(uvSample, 0xdeadbeef, 0), [...uvSample]);
  assert.deepEqual(uvLinear(dx, 0xdeadbeef, 0, 0), [...dx]);
  assert.deepEqual(uvLinear(dy, 0xdeadbeef, 0, 0), [...dy]);

  // World-space macro variation is bounded by SURFACE_TUNING and continuous across chunk borders (x=32).
  const mLeft = macroVariation(31.999, 2.0, 14.5);
  const mRight = macroVariation(32.001, 2.0, 14.5);
  for (let c = 0; c < 3; c += 1) assert.ok(Math.abs(mLeft[c]! - mRight[c]!) < 1e-3);
  assert.ok(Math.abs(mLeft[0]) <= SURFACE_TUNING.macroAlbedoAmp + 1e-9);
  assert.ok(Math.abs(mLeft[1]) <= SURFACE_TUNING.macroHueAmp + 1e-9);
  assert.ok(Math.abs(mLeft[2]) <= SURFACE_TUNING.macroRoughnessAmp + 1e-9);
}

// 6. Generated Three.js SDK bundle inlines surface spec and surface layer/class helpers cleanly.
{
  const threeTs = generateAllRuntimeSdks(['world.demo']).three[0]!.content;
  for (const symbol of [
    'SURFACE_CLASSES',
    'SURFACE_TUNING',
    'ASHFOX_SURFACE_CLASS_UNIFORMS',
    'packTerrainSurfaceLayerUniforms',
    'MeshPhysicalMaterial',
    'ashfoxStochasticUvGrad',
    'ashfoxMacroVariation',
    'ashfoxDetailNormal',
  ]) {
    assert.ok(threeTs.includes(symbol), `generated Three.js SDK includes ${symbol}`);
  }
}

console.log('sdksurface tests ok');
