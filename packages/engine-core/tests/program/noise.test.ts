import assert from 'node:assert/strict';
import { fbm2d, hash2d, hash3d, valueNoise2d } from '../../src/math/noise';
import { ridgedMultifractal2d, warpedRidged2d } from '../../src/compiler/world/noise';
import { curlNoise3D, voronoi2D } from '../../src/vfx/noise';

interface NoiseGoldenVector {
  readonly input: readonly [number, number, number, number];
  readonly mathHash2d: number;
  readonly villageHash2d: number;
  readonly vfxHash3d: number;
  readonly weatherSeededNoise: number;
  readonly worldValueNoise2d: number;
  readonly vfxValueNoise2d: number;
  readonly worldFbm2d: number;
  readonly vfxFbm2d: number;
  readonly worldRidged2d: number;
  readonly worldWarpedRidged2d: number;
  readonly vfxVoronoi2d: number;
  readonly vfxCurl3d: readonly [number, number, number];
}

// Recorded directly from origin/main (48ae9c0d7) before unifying math/noise.ts,
// compiler/world/noise.ts, compiler/world/village/contract.ts,
// compiler/structure/weather/weatherCtx.ts, and vfx/noise.ts.
const ORIGIN_MAIN_VECTORS: readonly NoiseGoldenVector[] = [
  {
    input: [-128.75, -19.25, -7, -42],
    mathHash2d: 0.9824606636539102,
    villageHash2d: 0.11402068406204244,
    vfxHash3d: 0.5314696334608527,
    weatherSeededNoise: 0.5314696333371103,
    worldValueNoise2d: 0.21747310371392814,
    vfxValueNoise2d: 0.2950355323878549,
    worldFbm2d: -0.19646204796318356,
    vfxFbm2d: 0.3595438852049337,
    worldRidged2d: 0.35690877562867984,
    worldWarpedRidged2d: 0.3309522559854428,
    vfxVoronoi2d: 0.4593834482302893,
    vfxCurl3d: [0.22125736869292034, -0.41399385727351745, -1.3853403268481224],
  },
  {
    input: [-3.5, 0.05, 0, 0],
    mathHash2d: 0.8788648149929941,
    villageHash2d: 0.25970531354185783,
    vfxHash3d: 0.8788648151976207,
    weatherSeededNoise: 0.8788648149929941,
    worldValueNoise2d: -0.008785680337285107,
    vfxValueNoise2d: 0.4949120815348083,
    worldFbm2d: -0.02571444883242524,
    vfxFbm2d: 0.4167883979724679,
    worldRidged2d: 0.7778552501553381,
    worldWarpedRidged2d: 0.10893229954729641,
    vfxVoronoi2d: 0.13902053634204325,
    vfxCurl3d: [-0.914846114163631, 0.7804938297267972, 0.44826507397632],
  },
  {
    input: [-0.05, -0.5, 11, 17],
    mathHash2d: 0.2584921969100833,
    villageHash2d: 0.737679451642949,
    vfxHash3d: 0.019406068143296536,
    weatherSeededNoise: 0.01940606813877821,
    worldValueNoise2d: 0.02451225754152997,
    vfxValueNoise2d: 0.5161858802272905,
    worldFbm2d: 0.025284213776911115,
    vfxFbm2d: 0.4707517643065634,
    worldRidged2d: 0.7210719049986427,
    worldWarpedRidged2d: 0.7848611452607382,
    vfxVoronoi2d: 0.080092319768891,
    vfxCurl3d: [-0.5557978528802632, 0.09459651241147671, 2.584297005533309],
  },
  {
    input: [0, 0, 0, 17],
    mathHash2d: 0.2584921969100833,
    villageHash2d: 3.9581209430373555e-9,
    vfxHash3d: 0.04314604262894626,
    weatherSeededNoise: 0.04314604261890054,
    worldValueNoise2d: -0.4830156061798334,
    vfxValueNoise2d: 0.04314604262894626,
    worldFbm2d: -0.1594496029118697,
    vfxFbm2d: 0.1644135374027336,
    worldRidged2d: 0.14451856992284115,
    worldWarpedRidged2d: 0.7957289692864219,
    vfxVoronoi2d: 0.3882769979308501,
    vfxCurl3d: [-0.11616529685497534, -0.33039217888864714, -0.609072582563383],
  },
  {
    input: [1.25, -3.75, 5, 99],
    mathHash2d: 0.5734649875666946,
    villageHash2d: 0.8813980212158985,
    vfxHash3d: 0.8828807910631599,
    weatherSeededNoise: 0.8828807908575982,
    worldValueNoise2d: 0.25637523988143585,
    vfxValueNoise2d: 0.41171734337208327,
    worldFbm2d: -0.038985651166703016,
    vfxFbm2d: 0.4019880967825294,
    worldRidged2d: 0.4866504771413357,
    worldWarpedRidged2d: 0.2697867592949945,
    vfxVoronoi2d: 0.3723448991063786,
    vfxCurl3d: [0.6302668946724321, 0.36880362223508933, -0.3265356695832249],
  },
  {
    input: [17.4, 23.6, -13, 404],
    mathHash2d: 0.16516412049531937,
    villageHash2d: 0.9590842286029561,
    vfxHash3d: 0.17627191896929217,
    weatherSeededNoise: 0.17627191892825067,
    worldValueNoise2d: -0.007391342859564665,
    vfxValueNoise2d: 0.4192501718809709,
    worldFbm2d: -0.035999044819785025,
    vfxFbm2d: 0.3474192165855007,
    worldRidged2d: 0.5494235281121808,
    worldWarpedRidged2d: 0.6893771077049374,
    vfxVoronoi2d: 0.2989040433564512,
    vfxCurl3d: [1.1579000592783468, 0.3230980931722166, -0.7772909110606574],
  },
  {
    input: [64.15, -91.85, 29, 1337],
    mathHash2d: 0.3866040683351457,
    villageHash2d: 0.19280697852205647,
    vfxHash3d: 0.8343225542535825,
    weatherSeededNoise: 0.8343225540593266,
    worldValueNoise2d: 0.04781056636204006,
    vfxValueNoise2d: 0.8678665851367952,
    worldFbm2d: -0.03627241979112578,
    vfxFbm2d: 0.6750429546978168,
    worldRidged2d: 0.7494016871044077,
    worldWarpedRidged2d: 0.550167074803576,
    vfxVoronoi2d: 0.17957370989154772,
    vfxCurl3d: [-0.5080660792417091, 0.06931285710290447, 0.5866472808723489],
  },
  {
    input: [255.95, 512.05, 101, 11987139],
    mathHash2d: 0.6135800809133798,
    villageHash2d: 0.4746051652996347,
    vfxHash3d: 0.19753113905841743,
    weatherSeededNoise: 0.19753113901242614,
    worldValueNoise2d: 0.4206124438775467,
    vfxValueNoise2d: 0.7603014174876207,
    worldFbm2d: 0.39286610953720724,
    vfxFbm2d: 0.6936097071705902,
    worldRidged2d: 0.32867346714261264,
    worldWarpedRidged2d: 0.702760015984167,
    vfxVoronoi2d: 0.5585482931807432,
    vfxCurl3d: [0.7475785459989698, 0.6145962944838684, 0.8201089138880653],
  },
];

const VFX_FBM_OPTIONS = { lattice: 'hash3d', signed: false, seedStep: 101 } as const;

for (const row of ORIGIN_MAIN_VECTORS) {
  const [x, y, z, seed] = row.input;
  const tag = `(${x}, ${y}, ${z}, seed=${seed})`;
  assert.equal(hash2d(x, y, seed), row.mathHash2d, `math hash2d ${tag}`);
  assert.equal(hash2d(x, y, seed, 'decimeter'), row.villageHash2d, `village hash2d ${tag}`);
  assert.equal(hash3d(x, y, z, seed, true), row.vfxHash3d, `vfx hash3d ${tag}`);
  assert.equal(hash3d(x, y, z, seed), row.weatherSeededNoise, `weather hash3d ${tag}`);
  assert.equal(
    valueNoise2d(x, y, seed, { signed: true }),
    row.worldValueNoise2d,
    `world valueNoise2d ${tag}`,
  );
  assert.equal(
    valueNoise2d(x, y, seed, { lattice: 'hash3d' }),
    row.vfxValueNoise2d,
    `vfx valueNoise2d ${tag}`,
  );
  assert.equal(fbm2d(x, y, seed, 4), row.worldFbm2d, `world fbm2d ${tag}`);
  assert.equal(fbm2d(x, y, seed, 3, 2.03, 0.5, VFX_FBM_OPTIONS), row.vfxFbm2d, `vfx fbm2d ${tag}`);
  assert.equal(ridgedMultifractal2d(x, y, seed, 5), row.worldRidged2d, `world ridged ${tag}`);
  assert.equal(warpedRidged2d(x, y, 0.02, seed), row.worldWarpedRidged2d, `world warped ${tag}`);
  assert.equal(voronoi2D(x, y, seed), row.vfxVoronoi2d, `vfx voronoi2D ${tag}`);
  assert.deepEqual(curlNoise3D(x, y, z, seed), row.vfxCurl3d, `vfx curlNoise3D ${tag}`);
}

// Verify decimeter mode default seed=17 matches explicit seed=17.
assert.equal(hash2d(-0.05, -0.5, undefined, 'decimeter'), hash2d(-0.05, -0.5, 17, 'decimeter'));

console.log('noise equivalence regression tests ok');
