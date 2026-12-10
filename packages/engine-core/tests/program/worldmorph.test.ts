import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { WORLD_BIOME_IDS } from '../../src/compiler/world/contract';
import { compileTestWorld } from '../support/world';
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

const measureCoastRadii = (
  heights: Float32Array,
  gridSize: number,
  worldSize: number,
  seaLevel: number,
): readonly number[] => {
  const radii: number[] = [];
  for (let i = 0; i < 36; i += 1) {
    const theta = (i / 36) * Math.PI * 2;
    const [dx, dz] = [Math.cos(theta), Math.sin(theta)];
    let landR = 0;
    for (let r = 8; r <= worldSize * 0.48; r += 2) {
      if (sampleHeight(heights, gridSize, worldSize, dx * r, dz * r) > seaLevel) {
        landR = r;
      }
    }
    radii.push(landR);
  }
  return radii;
};

const countLocalPeaks = (heights: Float32Array, gridSize: number, minElev: number): number => {
  let peaks = 0;
  for (let z = 2; z < gridSize - 2; z += 1) {
    for (let x = 2; x < gridSize - 2; x += 1) {
      const h = heights[z * gridSize + x]!;
      if (h < minElev) continue;
      let isPeak = true;
      for (let dz = -2; dz <= 2 && isPeak; dz += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          if (dx === 0 && dz === 0) continue;
          const nh = heights[(z + dz) * gridSize + (x + dx)]!;
          if (nh > h || (nh === h && (dz < 0 || (dz === 0 && dx < 0)))) {
            isPeak = false;
            break;
          }
        }
      }
      if (isPeak) peaks += 1;
    }
  }
  return peaks;
};

const decodePngRgbaMeanDiff = (pngBytes: Uint8Array): { meanR: number; meanB: number } => {
  let offset = 8;
  let [width, height, colorType] = [0, 0, 6];
  const idatParts: Buffer[] = [];
  while (offset + 8 <= pngBytes.length) {
    const len =
      ((pngBytes[offset]! << 24) |
        (pngBytes[offset + 1]! << 16) |
        (pngBytes[offset + 2]! << 8) |
        pngBytes[offset + 3]!) >>>
      0;
    const type = String.fromCharCode(
      pngBytes[offset + 4]!,
      pngBytes[offset + 5]!,
      pngBytes[offset + 6]!,
      pngBytes[offset + 7]!,
    );
    const d = offset + 8;
    if (type === 'IHDR') {
      width =
        ((pngBytes[d]! << 24) |
          (pngBytes[d + 1]! << 16) |
          (pngBytes[d + 2]! << 8) |
          pngBytes[d + 3]!) >>>
        0;
      height =
        ((pngBytes[d + 4]! << 24) |
          (pngBytes[d + 5]! << 16) |
          (pngBytes[d + 6]! << 8) |
          pngBytes[d + 7]!) >>>
        0;
      colorType = pngBytes[d + 9]!;
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(pngBytes.subarray(d, d + len)));
    } else if (type === 'IEND') break;
    offset = d + len + 4;
  }
  const bpp = colorType === 2 ? 3 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * bpp;
  const stride = rowBytes + 1;
  let [sumR, sumB] = [0, 0];
  for (let y = 0; y < height; y += 1) {
    const f = raw[y * stride]!;
    const row = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? row[i - bpp]! : 0;
      row[i] = f === 1 ? (raw[y * stride + 1 + i]! + left) & 0xff : raw[y * stride + 1 + i]!;
    }
    for (let x = 0; x < width; x += 1) {
      sumR += row[x * bpp]!;
      sumB += row[x * bpp + 2]!;
    }
  }
  const px = Math.max(1, width * height);
  return { meanR: sumR / px, meanB: sumB / px };
};

const testOrganicNonCircularCoastlines = (): void => {
  const mk = (coastWarp: number): number => {
    const unit = parseWorldSource(
      `ashfox 1
world coast_probe {
  terrain { size = 256u; chunk_size = 64u; seed = 42; hydrology { rivers = 0; lakes = false; } }
  region isle {
    landform = continent;
    at = (0, 0);
    radius = 96;
    elevation = 56;
    climate = temperate;
    blend = 18;
    coast_warp = ${coastWarp};
  }
}`,
      'coast_probe.ashfox',
    );
    const prod = compileTestWorld(unit);
    const radii = measureCoastRadii(
      prod.heightfield.heights,
      prod.heightfield.gridSize,
      prod.heightfield.size,
      prod.heightfield.seaLevel,
    );
    const mean = radii.reduce((a, b) => a + b, 0) / radii.length;
    const minR = Math.min(...radii);
    const maxR = Math.max(...radii);
    return (maxR - minR) / Math.max(1, mean);
  };

  const warpedRatio = mk(0.3);
  const smoothRatio = mk(0);
  assert.ok(
    warpedRatio >= 0.2,
    `expected organic non-circular coastline spread >= 0.20, got ${warpedRatio.toFixed(3)}`,
  );
  assert.ok(
    warpedRatio > smoothRatio * 2.5,
    `expected coast_warp=0.3 (${warpedRatio.toFixed(3)}) >> coast_warp=0 (${smoothRatio.toFixed(3)})`,
  );
};

const testMultiPeakRidgedSpire = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world massif_probe {
  terrain { size = 256u; chunk_size = 64u; seed = 42; erosion { hydraulic = 0.4; thermal = 0.25; } hydrology { rivers = 0; lakes = false; } }
  region spire {
    landform = ridged_spire;
    at = (0, 0);
    radius = 90;
    elevation = 110;
    climate = tundra;
    blend = 20;
    ruggedness = 0.7;
  }
}`,
    'massif_probe.ashfox',
  );
  const prod = compileTestWorld(unit);
  const hf = prod.heightfield;
  const peakCount = countLocalPeaks(hf.heights, hf.gridSize, hf.heightMax * 0.55);
  assert.ok(peakCount >= 2, `expected multi-peak tectonic massif (>= 2 peaks), got ${peakCount}`);
  assert.ok(hf.heightMax >= 85, `expected tall alpine summit >= 85m, got ${hf.heightMax}`);
};

const testSnowVsCliffContrast = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world alpine_probe {
  terrain { size = 256u; chunk_size = 64u; seed = 42; erosion { hydraulic = 0.55; thermal = 0.35; } hydrology { rivers = 2; lakes = true; } }
  region base_valley { landform = basin; at = (0, 0); radius = 120; elevation = 48; climate = temperate; blend = 20; }
  region frost_massif { landform = ridged_spire; at = (0, 0); radius = 84; elevation = 115; climate = tundra; blend = 22; }
}`,
    'alpine_probe.ashfox',
  );
  const prod = compileTestWorld(unit);
  const { biomes, splatmap } = prod.heightfield;
  const snowIdx = WORLD_BIOME_IDS.indexOf('snow_peak');
  const rockIdx = WORLD_BIOME_IDS.indexOf('alpine_rock');
  let snowCells = 0;
  let rockCells = 0;
  let snowHighSplat = 0;
  let rockHighSplat = 0;
  for (let i = 0; i < biomes.length; i += 1) {
    if (biomes[i] === snowIdx) {
      snowCells += 1;
      if (splatmap[i * 4 + 1]! > splatmap[i * 4]! && splatmap[i * 4 + 1]! >= 135) {
        snowHighSplat += 1;
      }
    } else if (biomes[i] === rockIdx) {
      rockCells += 1;
      if (splatmap[i * 4]! >= 200) rockHighSplat += 1;
    }
  }
  assert.ok(snowCells >= 400, `expected substantial snow_peak coverage (>= 400), got ${snowCells}`);
  assert.ok(rockCells >= 400, `expected substantial alpine_rock cliffs (>= 400), got ${rockCells}`);
  assert.ok(snowHighSplat / snowCells >= 0.85, 'expected snow_peak splat G dominance');
  assert.ok(rockHighSplat / rockCells >= 0.9, 'expected alpine_rock splat R dominance');
};

const testGoldenHourWarmLighting = (): void => {
  const mkWorld = (preset: 'golden_hour' | 'overcast_moody') => {
    const unit = parseWorldSource(
      `ashfox 1
world light_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  look { preset = ${preset}; sun_elevation = 16deg; sun_azimuth = 225deg; }
  region hill { landform = continent; at = (0, 0); radius = 54; elevation = 42; climate = temperate; }
}`,
      `light_${preset}.ashfox`,
    );
    return compileTestWorld(unit);
  };

  const golden = mkWorld('golden_hour');
  const overcast = mkWorld('overcast_moody');
  const goldenStage = golden.worldState.timeStages.find(
    (s) => s.stage === golden.worldState.defaultStage,
  )!;
  const overcastStage = overcast.worldState.timeStages.find(
    (s) => s.stage === overcast.worldState.defaultStage,
  )!;
  const goldenWarmth = goldenStage.ambientRgb[0] - goldenStage.ambientRgb[2];
  const overcastWarmth = overcastStage.ambientRgb[0] - overcastStage.ambientRgb[2];
  assert.ok(
    goldenWarmth > overcastWarmth + 0.05,
    `expected golden_hour warm ambient shift (R-B=${goldenWarmth.toFixed(3)}) > overcast (${overcastWarmth.toFixed(3)})`,
  );
  assert.ok(renderWorldTopMapPng(golden, 160, 100).byteLength > 100);
};

const testRegionKnobsAndValidation = (): void => {
  const defaultUnit = parseWorldSource(
    `ashfox 1
world knobs_default {
  terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region main { landform = continent; at = (0, 0); radius = 56; elevation = 50; climate = temperate; }
}`,
    'knobs_default.ashfox',
  );
  assert.equal(defaultUnit.regions[0]!.coastalPlain, 0.45);
  assert.equal(defaultUnit.regions[0]!.coastWarp, 0.3);
  assert.equal(defaultUnit.regions[0]!.ruggedness, 0.5);

  const compilePlain = (plain: number): Float32Array =>
    compileTestWorld(
      parseWorldSource(
        `ashfox 1
world plain_probe {
  terrain { size = 256u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region main { landform = continent; at = (0, 0); radius = 100; elevation = 70; climate = temperate; coast_warp = 0; coastal_plain = ${plain}; }
}`,
        'plain_probe.ashfox',
      ),
    ).heightfield.heights;

  const steepCoast = compilePlain(0);
  const gentleCoast = compilePlain(0.7);
  const gridSize = Math.round(Math.sqrt(steepCoast.length));
  const hSteep = sampleHeight(steepCoast, gridSize, 256, 72, 0);
  const hGentle = sampleHeight(gentleCoast, gridSize, 256, 72, 0);
  assert.ok(
    hSteep > hGentle + 6,
    `expected coastal_plain=0 (${hSteep}m) steeper/higher at outer shelf than coastal_plain=0.7 (${hGentle}m)`,
  );

  for (const [key, badVal] of [
    ['coastal_plain', -0.1],
    ['coast_warp', 1.2],
    ['ruggedness', -0.01],
  ] as const) {
    assert.throws(
      () =>
        parseWorldSource(
          `ashfox 1
world bad_knob {
  terrain { size = 64u; chunk_size = 64u; seed = 1; }
  region r { landform = island; at = (0, 0); radius = 24; elevation = 20; climate = temperate; ${key} = ${badVal}; }
}`,
          'bad_knob.ashfox',
        ),
      WorldInputError,
    );
  }
};

const testThreeFieldSplinesAndSoilDepth = (): void => {
  assert.ok(evalSpline(CONTINENTALNESS_SPLINE, -2) === -1);
  assert.ok(evalSpline(CONTINENTALNESS_SPLINE, 2) === 1);
  assert.ok(Math.abs(evalSpline(CONTINENTALNESS_SPLINE, -0.05)) < 1e-6);
  assert.ok(
    evalSpline(EROSION_SPLINE, -0.8) > evalSpline(EROSION_SPLINE, 0.8) * 5,
    'low erosion must amplify massif relief far above high-erosion valleys',
  );
  assert.ok(evalSpline(PV_SPLINE, 0.9) > evalSpline(PV_SPLINE, -0.9));
  assert.ok(Math.abs(foldPeaksValleys(2 / 3) - 1) < 1e-6);
  assert.ok(Math.abs(foldPeaksValleys(-2 / 3) - 1) < 1e-6);
  assert.ok(Math.abs(foldPeaksValleys(0) + 1) < 1e-6);

  const valleySoil = computeSoilDepth(0.15, 0.6, 0.4);
  const sheerCliffSoil = computeSoilDepth(1.9, -0.7, -0.2);
  const alluvialSoil = computeSoilDepth(0.2, 0.3, 0.9);
  assert.ok(valleySoil > 0.5, `expected positive valley soil depth, got ${valleySoil}`);
  assert.equal(sheerCliffSoil, 0, 'sheer low-erosion cliff must expose rock (soilDepth === 0)');
  assert.ok(alluvialSoil > valleySoil * 0.9);
};

const testTerrainEdgeContractsAndPerimeter = (): void => {
  assert.deepEqual(WORLD_TERRAIN_EDGES, ['landlocked', 'ocean']);

  for (const lf of ['basin', 'alpine_valley', 'canyon'] as const) {
    const unit = parseWorldSource(
      `ashfox 1
world def_${lf} {
  terrain { size = 128u; chunk_size = 64u; seed = 3; }
  region r { landform = ${lf}; at = (0, 0); radius = 56; elevation = 68; climate = temperate; }
}`,
      `${lf}.ashfox`,
    );
    assert.equal(unit.terrain.edge, 'landlocked');
  }
  for (const lf of ['continent', 'island'] as const) {
    const unit = parseWorldSource(
      `ashfox 1
world def_${lf} {
  terrain { size = 128u; chunk_size = 64u; seed = 3; }
  region r { landform = ${lf}; at = (0, 0); radius = 56; elevation = 48; climate = temperate; }
}`,
      `${lf}.ashfox`,
    );
    assert.equal(unit.terrain.edge, 'ocean');
  }

  const landlockedWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world rim_probe {
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; ocean_floor = -20; edge = landlocked; seed = 17; hydrology { rivers = 0; lakes = false; } }
  region bowl { landform = basin; at = (0, 0); radius = 110; elevation = 72; climate = temperate; }
}`,
      'rim_probe.ashfox',
    ),
  );
  const oceanWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world sea_probe {
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; ocean_floor = -20; edge = ocean; seed = 17; hydrology { rivers = 0; lakes = false; } }
  region bowl { landform = basin; at = (0, 0); radius = 72; elevation = 72; climate = temperate; }
}`,
      'sea_probe.ashfox',
    ),
  );
  const gs = landlockedWorld.heightfield.gridSize;
  const cornerChecks: readonly (readonly [number, number])[] = [
    [-124, -124],
    [124, -124],
    [-124, 124],
    [124, 124],
    [0, -124],
  ];
  for (const [wx, wz] of cornerChecks) {
    const hLand = sampleHeight(landlockedWorld.heightfield.heights, gs, 256, wx, wz);
    const hSea = sampleHeight(oceanWorld.heightfield.heights, gs, 256, wx, wz);
    assert.ok(
      hLand > 10,
      `landlocked perimeter at (${wx},${wz}) must stay elevated alpine rim, got ${hLand}`,
    );
    assert.ok(hSea < 0, `ocean perimeter at (${wx},${wz}) must drop below sea_level, got ${hSea}`);
  }

  assert.throws(
    () =>
      parseWorldSource(
        `ashfox 1
world bad_edge {
  terrain { size = 64u; chunk_size = 64u; edge = cliff; }
}`,
        'bad_edge.ashfox',
      ),
    WorldInputError,
  );
};

const testFlatPlainShelfStepSpacing = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world meadow_probe {
  terrain { size = 256u; chunk_size = 64u; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region meadow {
    landform = continent;
    at = (0, 0);
    radius = 112;
    elevation = 64;
    climate = temperate;
    coastal_plain = 0.7;
  }
}`,
    'meadow_probe.ashfox',
  );
  const hf = compileTestWorld(unit).heightfield;
  let lowland = 0;
  let flatStep0 = 0;
  for (let z = 1; z < hf.gridSize - 1; z += 1) {
    for (let x = 1; x < hf.gridSize - 1; x += 1) {
      const i = z * hf.gridSize + x;
      const h = hf.heights[i]!;
      if (h <= hf.seaLevel || h > hf.seaLevel + 12) continue;
      lowland += 1;
      const dx = Math.abs(Math.round(hf.heights[i + 1]!) - Math.round(h));
      const dz = Math.abs(Math.round(hf.heights[i + hf.gridSize]!) - Math.round(h));
      if (Math.max(dx, dz) === 0) flatStep0 += 1;
    }
  }
  const flatRatio = flatStep0 / Math.max(1, lowland);
  assert.ok(
    flatRatio >= 0.72,
    `expected broad playable coastal/meadow plain shelf (flat ratio >= 0.72), got ${flatRatio.toFixed(3)}`,
  );
};

testOrganicNonCircularCoastlines();
testMultiPeakRidgedSpire();
testSnowVsCliffContrast();
testGoldenHourWarmLighting();
testRegionKnobsAndValidation();
testThreeFieldSplinesAndSoilDepth();
testTerrainEdgeContractsAndPerimeter();
testFlatPlainShelfStepSpacing();
