import assert from 'node:assert/strict';
import { computeSoilDepth } from '../../src/compiler/world/soilDepth';
import {
  CONTINENTALNESS_SPLINE,
  EROSION_SPLINE,
  PV_SPLINE,
  evalSpline,
  foldPeaksValleys,
} from '../../src/compiler/world/splines';
import { renderWorldTopMapPng } from '../../src/export/targets/gltf/world/worldQa';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_TERRAIN_EDGES } from '../../src/project/world/contract';
import { testBiomes } from '../support/look';
import { compileTestWorld } from '../support/world';

const compileW = (id: string, body: string) =>
  compileTestWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));

const sampleHeight = (
  heights: Float32Array,
  gridSize: number,
  worldSize: number,
  wx: number,
  wz: number,
): number => {
  const half = worldSize * 0.5;
  const gx = Math.max(
    0,
    Math.min(gridSize - 1, Math.round(((wx + half) / worldSize) * (gridSize - 1))),
  );
  const gz = Math.max(
    0,
    Math.min(gridSize - 1, Math.round(((wz + half) / worldSize) * (gridSize - 1))),
  );
  return heights[gz * gridSize + gx]!;
};

// 1. Organic non-circular coastlines
{
  const spread = (warp: number) => {
    const hf = compileW(
      'coast_probe',
      `terrain { size = 256u; chunk_size = 64u; seed = 42; hydrology { rivers = 0; lakes = false; } } region isle { landform = continent; at = (0, 0); radius = 96; elevation = 56; climate = temperate; blend = 18; coast_warp = ${warp}; }`,
    ).heightfield;
    const radii = Array.from({ length: 36 }, (_, i) => {
      const t = (i / 36) * Math.PI * 2,
        [dx, dz] = [Math.cos(t), Math.sin(t)];
      let landR = 0;
      for (let r = 8; r <= hf.size * 0.48; r += 2)
        if (sampleHeight(hf.heights, hf.gridSize, hf.size, dx * r, dz * r) > hf.seaLevel) landR = r;
      return landR;
    });
    const mean = radii.reduce((a, b) => a + b, 0) / radii.length;
    return (Math.max(...radii) - Math.min(...radii)) / Math.max(1, mean);
  };
  const warped = spread(0.3),
    smooth = spread(0);
  assert.ok(warped >= 0.2 && warped > smooth * 2.5);
}

// 2. Multi-peak ridged spire
{
  const hf = compileW(
    'massif_probe',
    'terrain { size = 256u; chunk_size = 64u; seed = 42; erosion { hydraulic = 0.4; thermal = 0.25; } hydrology { rivers = 0; lakes = false; } } region spire { landform = ridged_spire; at = (0, 0); radius = 90; elevation = 110; climate = tundra; blend = 20; ruggedness = 0.7; }',
  ).heightfield;
  let peaks = 0;
  for (let z = 2; z < hf.gridSize - 2; z += 1) {
    for (let x = 2; x < hf.gridSize - 2; x += 1) {
      const h = hf.heights[z * hf.gridSize + x]!;
      if (h < hf.heightMax * 0.55) continue;
      let isPeak = true;
      for (let dz = -2; dz <= 2 && isPeak; dz += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          if (dx === 0 && dz === 0) continue;
          const nh = hf.heights[(z + dz) * hf.gridSize + (x + dx)]!;
          if (nh > h || (nh === h && (dz < 0 || (dz === 0 && dx < 0)))) {
            isPeak = false;
            break;
          }
        }
      }
      if (isPeak) peaks += 1;
    }
  }
  assert.ok(peaks >= 2 && hf.heightMax >= 85);
}

// 3. Snow vs cliff splatmap contrast
{
  const { biomes, splatmap } = compileW(
    'alpine_probe',
    'terrain { size = 256u; chunk_size = 64u; seed = 42; erosion { hydraulic = 0.55; thermal = 0.35; } hydrology { rivers = 2; lakes = true; } } region base_valley { landform = basin; at = (0, 0); radius = 120; elevation = 48; climate = temperate; blend = 20; } region frost_massif { landform = ridged_spire; at = (0, 0); radius = 84; elevation = 115; climate = tundra; blend = 22; }',
  ).heightfield;
  const snowIdx = testBiomes.indexOf('snow_peak'),
    rockIdx = testBiomes.indexOf('alpine_rock');
  let snow = 0,
    rock = 0,
    snowHi = 0,
    rockHi = 0;
  for (let i = 0; i < biomes.length; i += 1) {
    if (biomes[i] === snowIdx) {
      snow++;
      if (splatmap[i * 4 + 1]! > splatmap[i * 4]! && splatmap[i * 4 + 1]! >= 135) snowHi++;
    } else if (biomes[i] === rockIdx) {
      rock++;
      if (splatmap[i * 4]! >= 200) rockHi++;
    }
  }
  assert.ok(snow >= 400 && rock >= 400 && snowHi / snow >= 0.85 && rockHi / rock >= 0.9);
}

// 4. Golden hour warm lighting & top-map PNG
{
  const mk = (preset: string) =>
    compileW(
      `light_${preset}`,
      `terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } } look { preset = ${preset}; sun_elevation = 16deg; sun_azimuth = 225deg; } region hill { landform = continent; at = (0, 0); radius = 54; elevation = 42; climate = temperate; }`,
    );
  const golden = mk('golden_hour'),
    overcast = mk('overcast_moody');
  const warmth = (w: typeof golden) => {
    const s = w.worldState.timeStages.find((x) => x.stage === w.worldState.defaultStage)!;
    return s.ambientRgb[0] - s.ambientRgb[2];
  };
  assert.ok(
    warmth(golden) > warmth(overcast) + 0.05 &&
      renderWorldTopMapPng(golden, 160, 100).byteLength > 100,
  );
}

// 5. Region knobs, coastal_plain slope & validation
{
  const def = parseWorldSource(
    'ashfox 1\nworld knobs_default { terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } } region main { landform = continent; at = (0, 0); radius = 56; elevation = 50; climate = temperate; } }',
    'knobs_default.ashfox',
  ).regions[0]!;
  assert.deepEqual([def.coastalPlain, def.coastWarp, def.ruggedness], [0.45, 0.3, 0.5]);
  const plain = (p: number) =>
    compileW(
      'plain_probe',
      `terrain { size = 256u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } } region main { landform = continent; at = (0, 0); radius = 100; elevation = 70; climate = temperate; coast_warp = 0; coastal_plain = ${p}; }`,
    ).heightfield;
  const steep = plain(0),
    gentle = plain(0.7);
  assert.ok(
    sampleHeight(steep.heights, steep.gridSize, 256, 72, 0) >
      sampleHeight(gentle.heights, gentle.gridSize, 256, 72, 0) + 6,
  );
  for (const [k, v] of [
    ['coastal_plain', -0.1],
    ['coast_warp', 1.2],
    ['ruggedness', -0.01],
  ] as const) {
    assert.throws(
      () =>
        parseWorldSource(
          `ashfox 1\nworld bad_knob { terrain { size = 64u; chunk_size = 64u; seed = 1; } region r { landform = island; at = (0, 0); radius = 24; elevation = 20; climate = temperate; ${k} = ${v}; } }`,
          'bad.ashfox',
        ),
      WorldInputError,
    );
  }
}

// 6. Three-field splines, soil depth, terrain edge contracts & flat plain shelf spacing
{
  assert.ok(
    evalSpline(CONTINENTALNESS_SPLINE, -2) === -1 &&
      evalSpline(CONTINENTALNESS_SPLINE, 2) === 1 &&
      Math.abs(evalSpline(CONTINENTALNESS_SPLINE, -0.05)) < 1e-6,
  );
  assert.ok(
    evalSpline(EROSION_SPLINE, -0.8) > evalSpline(EROSION_SPLINE, 0.8) * 5 &&
      evalSpline(PV_SPLINE, 0.9) > evalSpline(PV_SPLINE, -0.9),
  );
  assert.ok(
    Math.abs(foldPeaksValleys(2 / 3) - 1) < 1e-6 &&
      Math.abs(foldPeaksValleys(-2 / 3) - 1) < 1e-6 &&
      Math.abs(foldPeaksValleys(0) + 1) < 1e-6,
  );
  const valleySoil = computeSoilDepth(0.15, 0.6, 0.4);
  assert.ok(
    valleySoil > 0.5 &&
      computeSoilDepth(1.9, -0.7, -0.2) === 0 &&
      computeSoilDepth(0.2, 0.3, 0.9) > valleySoil * 0.9,
  );

  assert.deepEqual(WORLD_TERRAIN_EDGES, ['landlocked', 'ocean']);
  for (const [lf, edge] of [
    ['basin', 'landlocked'],
    ['alpine_valley', 'landlocked'],
    ['canyon', 'landlocked'],
    ['continent', 'ocean'],
    ['island', 'ocean'],
  ] as const) {
    assert.equal(
      parseWorldSource(
        `ashfox 1\nworld def_${lf} { terrain { size = 128u; chunk_size = 64u; seed = 3; } region r { landform = ${lf}; at = (0, 0); radius = 56; elevation = 48; climate = temperate; } }`,
        `${lf}.ashfox`,
      ).terrain.edge,
      edge,
    );
  }
  const landW = compileW(
    'rim_probe',
    'terrain { size = 256u; chunk_size = 64u; sea_level = 0; ocean_floor = -20; edge = landlocked; seed = 17; hydrology { rivers = 0; lakes = false; } } region bowl { landform = basin; at = (0, 0); radius = 110; elevation = 72; climate = temperate; }',
  );
  const seaW = compileW(
    'sea_probe',
    'terrain { size = 256u; chunk_size = 64u; sea_level = 0; ocean_floor = -20; edge = ocean; seed = 17; hydrology { rivers = 0; lakes = false; } } region bowl { landform = basin; at = (0, 0); radius = 72; elevation = 72; climate = temperate; }',
  );
  for (const [wx, wz] of [
    [-124, -124],
    [124, -124],
    [-124, 124],
    [124, 124],
    [0, -124],
  ] as const) {
    assert.ok(
      sampleHeight(landW.heightfield.heights, landW.heightfield.gridSize, 256, wx, wz) > 10,
    );
    assert.ok(sampleHeight(seaW.heightfield.heights, seaW.heightfield.gridSize, 256, wx, wz) < 0);
  }
  assert.throws(
    () =>
      parseWorldSource(
        'ashfox 1\nworld bad_edge { terrain { size = 64u; chunk_size = 64u; edge = cliff; } }',
        'bad.ashfox',
      ),
    WorldInputError,
  );

  const hf = compileW(
    'meadow_probe',
    'terrain { size = 256u; chunk_size = 64u; seed = 21; hydrology { rivers = 0; lakes = false; } } region meadow { landform = continent; at = (0, 0); radius = 112; elevation = 64; climate = temperate; coastal_plain = 0.7; }',
  ).heightfield;
  let lowland = 0,
    flat0 = 0;
  for (let z = 1; z < hf.gridSize - 1; z += 1) {
    for (let x = 1; x < hf.gridSize - 1; x += 1) {
      const i = z * hf.gridSize + x,
        h = hf.heights[i]!;
      if (h <= hf.seaLevel || h > hf.seaLevel + 12) continue;
      lowland++;
      if (
        Math.max(
          Math.abs(Math.round(hf.heights[i + 1]!) - Math.round(h)),
          Math.abs(Math.round(hf.heights[i + hf.gridSize]!) - Math.round(h)),
        ) === 0
      )
        flat0++;
    }
  }
  assert.ok(flat0 / Math.max(1, lowland) >= 0.72);
}
