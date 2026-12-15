import assert from 'node:assert/strict';
import * as THREE from 'three';
import { syntheticNpcKit } from '../support/npckit';
import {
  createWetShelterSampler,
  queryChunkWetExposure,
} from '../../../../packages/library/sdk/spec/wetness';
import {
  LifeVehicles,
  applyDynamicWetExposure,
  createAshfoxRuntime,
  createAshfoxWaterMaterial,
  createAshfoxWorldAtmosphere,
  ensureInstancedWetExposureAttr,
  syncDynamicLifeWetExposure,
  type AshfoxWorldChunkHandle,
  type AshfoxWorldManifest,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { samplePropSkyExposure } from '../../src/export/targets/gltf/world/worldScatter';

// 1. Three.js global wetness shader chaining, Option (B) attribute separation & zero recompiles.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const terrainGeo = new THREE.BoxGeometry(2, 1, 2);
  const skyEdgeBuf = new Float32Array(terrainGeo.attributes.position!.count * 4);
  for (let i = 0; i < terrainGeo.attributes.position!.count; i += 1) {
    skyEdgeBuf[i * 4] = 1;
    skyEdgeBuf[i * 4 + 1] = 0;
  }
  terrainGeo.setAttribute('_sky_edge', new THREE.BufferAttribute(skyEdgeBuf, 4));
  const sharedMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
  const indoorTerrain = new THREE.Mesh(terrainGeo, sharedMat);
  const openGeo = new THREE.BoxGeometry(2, 1, 2);
  const openTerrain = new THREE.Mesh(openGeo, sharedMat);

  const scatterGeo = new THREE.BoxGeometry(1, 1, 1);
  scatterGeo.setAttribute(
    'uv1',
    new THREE.BufferAttribute(new Float32Array(scatterGeo.attributes.position!.count * 2), 2),
  );
  const scatterMesh = new THREE.Mesh(
    scatterGeo,
    new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
  );
  const vehicles = new LifeVehicles(
    [
      {
        id: 'v1',
        model: 'parked_sedan',
        kind: 'sedan',
        color: 0xcc3322,
        speedMps: 6,
        points: [
          [0, 0, 0],
          [20, 0, 0],
        ],
        stages: ['noon'],
      },
    ],
    syntheticNpcKit(['parked_sedan']).kit,
  );
  const vehicleMesh = vehicles.meshes[0]!;
  assert.ok(
    (vehicleMesh.material as THREE.MeshStandardMaterial).isMeshStandardMaterial,
    'worldVehicles upgraded to MeshStandardMaterial',
  );
  ensureInstancedWetExposureAttr(vehicleMesh);

  root.add(indoorTerrain, openTerrain, scatterMesh, vehicleMesh);
  scene.add(root);

  const atmo = createAshfoxWorldAtmosphere(scene);
  atmo.attach(root);
  atmo.setEnabled(true);

  const indoorMat = indoorTerrain.material as THREE.MeshStandardMaterial;
  const openMat = openTerrain.material as THREE.MeshStandardMaterial;
  const scatterMat = scatterMesh.material as THREE.MeshStandardMaterial;
  const vehMat = vehicleMesh.material as THREE.MeshStandardMaterial;

  assert.equal(indoorMat.defines?.ASHFOX_HAS_SKY_EXPOSURE, 1, 'indoor terrain binds _SKY_EDGE.y');
  assert.equal(
    indoorMat.defines?.ASHFOX_HAS_SKY_ACCESS,
    1,
    'packed _SKY_EDGE binds .x sky access (1.0 above ground) alongside .y exposure',
  );
  assert.notEqual(indoorMat, openMat, 'shared material clones cleanly per exposure attribute');
  assert.equal(openMat.defines?.ASHFOX_HAS_SKY_EXPOSURE, undefined);
  assert.equal(scatterMat.defines?.ASHFOX_SCATTER_SKY_EXPOSURE, 1);
  assert.equal(vehMat.defines?.ASHFOX_HAS_INST_WET_EXPOSURE, 1);

  const compileOne = (mat: THREE.MeshStandardMaterial) => {
    const shader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    };
    mat.onBeforeCompile(
      shader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    return shader;
  };

  const sIndoor = compileOne(indoorMat);
  const sScatter = compileOne(scatterMat);
  const sVeh = compileOne(vehMat);
  const sharedUniforms = atmo.getWetnessUniforms();

  for (const s of [sIndoor, sScatter, sVeh]) {
    for (const k of [
      'uAshfoxRainIntensity',
      'uAshfoxSurfaceWetness',
      'uAshfoxPuddleCoverage',
      'uAshfoxRippleTime',
    ] as const) {
      assert.equal(s.uniforms[k], sharedUniforms[k]);
    }
    assert.match(s.fragmentShader, /ashfoxWetSkyMask\(/);
    assert.match(s.fragmentShader, /ashfoxApplyWetnessPbr\(/);
    assert.match(s.fragmentShader, /ashfoxWetRippleNormal\(/);
    assert.ok(
      s.fragmentShader.indexOf('ashfoxApplyWetnessPbr(') <
        s.fragmentShader.indexOf('#include <lights_fragment_begin>'),
      'wetness modifies PhysicalMaterial before lights_fragment_begin',
    );
  }
  assert.match(sVeh.fragmentShader, /uVehLights/, 'vehicle shader chains cleanly with wetness');

  const [keyBefore, versionBefore] = [indoorMat.customProgramCacheKey(), indoorMat.version];
  atmo.setWetness({ rainIntensity: 0.9, surfaceWetness: 0.85, puddleCoverage: 0.6 });
  assert.deepEqual(
    [
      sharedUniforms.uAshfoxRainIntensity.value,
      sharedUniforms.uAshfoxSurfaceWetness.value,
      sharedUniforms.uAshfoxPuddleCoverage.value,
    ],
    [0.9, 0.85, 0.6],
  );
  assert.equal(indoorMat.customProgramCacheKey(), keyBefore, 'zero recompiles on setWetness');
  assert.equal(indoorMat.version, versionBefore, 'material.version unchanged');

  let openDisposed = 0;
  openMat.addEventListener('dispose', () => {
    openDisposed += 1;
  });
  atmo.dispose();
  assert.equal(openDisposed, 1, 'atmosphere owns and disposes generated wet material variant');
  vehicles.dispose();
  [terrainGeo, openGeo, scatterGeo].forEach((g) => g.dispose());
  [sharedMat, scatterMat].forEach((m) => m.dispose());
}

// 2. O(1) dynamic-entity roof occlusion (worldWetExposure.ts) with real wall + roof slab colliders.
{
  const manifest = { size: 64, chunkSize: 32 } as Pick<AshfoxWorldManifest, 'size' | 'chunkSize'>;
  const subCellIdx = 1 * 4 + 1;
  const subSpan = {
    cellIdx: subCellIdx,
    walkable: true,
    portal: false,
    road: false,
    skyAccess: 0.05,
    floorY: -10,
    ceilingY: -4,
  };
  const chunk = {
    cx: 1,
    cz: 1,
    meta: {
      cx: 1,
      cz: 1,
      boundsMin: [0, -16, 0],
      boundsMax: [32, 16, 32],
      heightMin: -16,
      heightMax: 16,
    },
    root: new THREE.Group(),
    boxColliders: [
      { min: [0, 4, 0], max: [10, 5, 10], kind: 'structure' },
      { min: [12, 3, 0], max: [18, 4, 6], kind: 'overhang' },
      { min: [20, 4, 0], max: [26, 5, 6], kind: 'bridge' },
      { min: [28, 0, 0], max: [29, 6, 1], kind: 'trunk' },
    ],
    subData: { subRes: 4, byCell: new Map([[subCellIdx, [subSpan]]]) },
  } as unknown as AshfoxWorldChunkHandle;

  const q = (x: number, y: number, z: number) => queryChunkWetExposure(chunk, manifest, x, y, z);
  assert.equal(q(5, 1, 5), 0, 'inside roofed structure is dry');
  assert.equal(q(5, 5.2, 5), 1, 'on top of roof is exposed');
  assert.equal(q(15, 1, 3), 0, 'deep under overhang is dry');
  const eave = q(12.15, 1, 3);
  assert.ok(eave > 0 && eave < 0.28, `overhang eave gradient: got ${eave}`);
  assert.equal(q(23, 1, 3), 0, 'under bridge is dry');
  assert.equal(q(23, 5.1, 3), 1, 'on top of bridge is exposed');
  assert.equal(q(28.5, 1, 0.5), 1, 'tree trunk does not shelter');
  assert.equal(q(10, -7, 10), 0, 'subterranean cave is dry');
  assert.equal(q(15, 1, 20), 1, 'open courtyard is exposed');

  const inst = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
    2,
  );
  const m = new THREE.Matrix4();
  m.makeTranslation(5, 0.2, 5);
  inst.setMatrixAt(0, m);
  m.makeTranslation(15, 0.2, 20);
  inst.setMatrixAt(1, m);
  syncDynamicLifeWetExposure(inst, (x, y, z) => queryChunkWetExposure(chunk, manifest, x, y, z));
  const instAttr = inst.geometry.getAttribute(
    'aAshfoxWetExposure',
  ) as THREE.InstancedBufferAttribute;
  assert.equal(instAttr.getX(0), 0, 'indoor NPC/vehicle instance stays dry');
  assert.equal(instAttr.getX(1), 1, 'outdoor NPC/vehicle instance glistens');

  const armorPiece = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
  );
  applyDynamicWetExposure(armorPiece, 0);
  const armorRef = (armorPiece.userData as { __ashfoxEntityWetExposureRef?: { value: number } })
    .__ashfoxEntityWetExposureRef;
  assert.equal(armorRef?.value, 0, 'equipped armor indoors stays dry');
  assert.equal(armorPiece.geometry.getAttribute('_sky_edge'), undefined, 'geometry untouched');
  applyDynamicWetExposure(armorPiece, 1);
  assert.equal(armorRef?.value, 1, 'equipped armor outdoors glistens');
  [inst.geometry, armorPiece.geometry].forEach((g) => g.dispose());
  [inst.material as THREE.Material, armorPiece.material as THREE.Material].forEach((mt) =>
    mt.dispose(),
  );
}

// 3. Water-rain coupling: live uSkyIrradiance, uDaylight, uRainIntensity, uWetness & vSkyExposure fallback.
{
  const waterGeo = new THREE.PlaneGeometry(4, 4);
  const plainWater = createAshfoxWaterMaterial(
    new Set([new THREE.Mesh(waterGeo, new THREE.MeshStandardMaterial())]),
  );
  assert.equal(plainWater.uniforms.uHasSkyExposure!.value, 0);
  assert.equal(plainWater.uniforms.uRainIntensity!.value, 0);
  assert.equal(plainWater.uniforms.uWetness!.value, 0);
  assert.equal(plainWater.uniforms.uDaylight!.value, 1);
  assert.ok(plainWater.uniforms.uSkyIrradiance!.value instanceof THREE.Color);
  assert.match(
    plainWater.vertexShader,
    /vSkyExposure = uHasSkyExposure > 0\.5 \? clamp\(_sky_edge\.y, 0\.0, 1\.0\) : vSkyAccess;/,
  );
  assert.match(plainWater.fragmentShader, /ashfoxWetSkyMask\(vSkyExposure, uRainIntensity,/);
  assert.match(plainWater.fragmentShader, /ashfoxWetRippleNormal\(/);

  waterGeo.setAttribute(
    '_sky_edge',
    new THREE.BufferAttribute(new Float32Array(waterGeo.attributes.position!.count * 4), 4),
  );
  const maskedWater = createAshfoxWaterMaterial(
    new Set([new THREE.Mesh(waterGeo, new THREE.MeshStandardMaterial())]),
  );
  assert.equal(maskedWater.uniforms.uHasSkyExposure!.value, 1);
  plainWater.dispose();
  maskedWater.dispose();
  waterGeo.dispose();
}

// 4. End-to-end AshfoxWorldHandle rain cycle, water coupling, and roof-occlusion query.
const testWorldRainCycle = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const waterGeo = new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2).translate(0, 2, 0);
  const makeGroup = (water: boolean): THREE.Group => {
    const g = new THREE.Group();
    const m = new THREE.Mesh(
      water ? waterGeo.clone() : new THREE.BoxGeometry(2, 1, 2),
      new THREE.MeshStandardMaterial(water ? { name: 'world_water' } : undefined),
    );
    if (water) m.userData.ashfoxRole = 'water';
    g.add(m);
    return g;
  };
  // This prop belongs to c_2_2 in double precision but its GLB translation lands on c_3_2.
  const seamProp = {
    asset: 'village_barrels',
    position: [32 - 2 ** -22, 1.5, 8],
    scale: 1,
    rotationY: 0,
  } as const;
  const caveProbe = [seamProp.position[0], 1.5, 24] as const;
  const subPath = 'chunks/c_3_2.sub.bin';
  const sub = new Uint8Array(24);
  sub.set([65, 83, 85, 66, 1, 0, 4, 0, 1, 0, 0, 0, 12, 0, 1, 0]);
  const subView = new DataView(sub.buffer);
  subView.setFloat32(16, 0, true);
  subView.setFloat32(20, 3, true);
  const subRequests: string[] = [];
  const makeSeamChunk = () => {
    const group = new THREE.Group();
    const scatter = new THREE.InstancedMesh(
      new THREE.BoxGeometry(),
      new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
      2,
    );
    scatter.userData.ashfoxRole = 'scatter_solid';
    scatter.setMatrixAt(0, new THREE.Matrix4().makeTranslation(...seamProp.position));
    scatter.setMatrixAt(1, new THREE.Matrix4().makeTranslation(...caveProbe));
    group.add(scatter);
    return group;
  };

  const runtime = createAshfoxRuntime({
    scene,
    fetchFn: async (input) => {
      const url = String(input);
      if (!url.endsWith(subPath)) return new Response(null, { status: 404 });
      subRequests.push(url);
      return new Response(sub);
    },
    loader: {
      loadAsync: async (url: string) => ({
        scene: url.includes('c_2_2') ? makeSeamChunk() : makeGroup(url.includes('horizon')),
        animations: [],
      }),
    } as never,
  });
  const mkWeather = (
    preset: string,
    fogMultiplier: number,
    windSpeed: number,
    precipIntensity: number,
  ) => ({
    preset,
    precipKind: preset === 'rain' ? 'rain' : 'none',
    climates: ['temperate'],
    fogMultiplier,
    windSpeed,
    precipIntensity,
  });
  const manifest = {
    schemaVersion: 1,
    id: 'wet_test',
    size: 64,
    chunkSize: 32,
    chunksPerAxis: 2,
    heightMin: 0,
    heightMax: 16,
    seaLevel: 2,
    horizonFile: 'world_horizon.glb',
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 32,
      spacing: 1,
      decodeMin: 0,
      decodeMax: 16,
    },
    worldState: {
      defaultStage: 'noon',
      timeStages: [
        {
          stage: 'noon',
          sunElevationDeg: 55,
          sunAzimuthDeg: 180,
          skyColor: '#4c88d4',
          horizonColor: '#c4def5',
          fogColor: '#cfe4f7',
          fogDensity: 0.001,
          ambientRgb: [0.9, 0.92, 0.96],
        },
      ],
      weatherPresets: [mkWeather('clear', 1, 2, 0), mkWeather('rain', 1.6, 7, 0.72)],
      nightLights: [],
    },
    chunks: [
      {
        cx: 1,
        cz: 1,
        boundsMin: [0, 0, 0],
        boundsMax: [32, 16, 32],
        heightMin: 0,
        heightMax: 16,
        boxColliders: [{ min: [4, 4, 4], max: [12, 5, 12], kind: 'structure' }],
      },
    ],
  } as unknown as AshfoxWorldManifest;
  const world = await runtime.loadWorld('wet_test', { manifest, streamSidecars: false });
  world.attachAtmosphere();
  await world.loadChunk(1, 1);
  assert.equal(world.getWetness().rainIntensity, 0);
  assert.equal(world.queryWetExposureAt(8, 1, 8), 0, 'structure shelters dynamic entity');
  assert.equal(world.queryWetExposureAt(20, 1, 20), 1, 'open ground is exposed');
  assert.equal(world.setWeather('rain')?.preset, 'rain');
  world.update(20);
  const raining = world.getWetness();
  assert.ok(raining.rainIntensity > 0.65 && raining.surfaceWetness > 0.35);
  const waterUniforms = ((world.horizon.children[0] as THREE.Mesh).material as THREE.ShaderMaterial)
    .uniforms;
  assert.equal(waterUniforms.uRainIntensity!.value, raining.rainIntensity);
  assert.equal(waterUniforms.uWetness!.value, raining.surfaceWetness);
  assert.equal(world.atmosphere!.getWetnessUniforms().uAshfoxShoreRange.value.z, 1);
  world.setWetness({ surfaceWetness: 0.95, puddleCoverage: 0.7 });
  assert.equal(world.getWetness().surfaceWetness, 0.95);
  world.setWeather('clear');
  world.update(45);
  assert.ok(world.getWetness().rainIntensity < 0.01 && world.getWetness().surfaceWetness < 0.9);
  const seamChunks = [
    {
      cx: 2,
      cz: 2,
      boundsMin: [0, 0, 0],
      boundsMax: [32, 24, 32],
      heightMin: 0,
      heightMax: 24,
      boxColliders: [{ min: [28, 4, 4], max: [32, 5, 12], kind: 'structure' }],
    },
    {
      cx: 3,
      cz: 2,
      subBinPath: subPath,
      subSpanCount: 1,
      boundsMin: [32, 0, 0],
      boundsMax: [64, 24, 32],
      heightMin: 0,
      heightMax: 24,
      boxColliders: [{ min: [32, 4, 4], max: [36, 5, 12], kind: 'structure' }],
    },
  ] as const;
  const seamManifest = {
    ...manifest,
    chunks: seamChunks,
    id: 'wet_seam',
    size: 128,
    chunksPerAxis: 4,
  };
  const seam = await runtime.loadWorld(seamManifest.id, {
    manifest: seamManifest,
    streamSidecars: false,
  });
  const sample = createWetShelterSampler(seamManifest, (cx, cz) =>
    seamChunks.find((chunk) => chunk.cx === cx && chunk.cz === cz),
  );
  assert.equal(Math.floor((seamProp.position[0] + 64) / 32), 2);
  assert.equal(Math.fround(seamProp.position[0]), 32);
  const baked = samplePropSkyExposure(seamProp, sample);
  assert.equal(baked, 0, 'continuous roof shelters the float32 translation at the seam');
  const seamBuffer = async () => {
    const chunk = (await seam.loadChunk(2, 2))!;
    const scatter = chunk.root.children[0] as THREE.InstancedMesh;
    return Array.from(scatter.geometry.getAttribute('aAshfoxWetExposure').array);
  };
  assert.deepEqual(
    await seamBuffer(),
    [baked, 0],
    'seam uses manifest shelter and cave data before the neighbor is loaded',
  );
  assert.equal(subRequests.length, 1, 'fetches only the sampled neighbor cave sidecar');
  assert.deepEqual(
    seam.getLoadedChunks().map(({ cx }) => cx),
    [2],
  );
  seam.unloadChunk(2, 2);
  await seam.loadChunk(3, 2);
  assert.deepEqual(
    await seamBuffer(),
    [baked, 0],
    'seam buffer is identical after reload with the neighbor loaded',
  );
  seam.dispose();

  world.dispose();
  runtime.dispose();
  waterGeo.dispose();
};

const pending = testWorldRainCycle().then(() =>
  console.log(
    'sdkwetworld: Three.js global wetness chaining, roof occlusion, water coupling & rain cycle ok',
  ),
);
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
