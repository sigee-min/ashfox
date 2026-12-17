import assert from 'node:assert/strict';
import * as THREE from 'three';
import { syntheticNpcKit } from '../support/npckit';
import { checkCrowdWetTicks } from '../support/crowdedits';
import { gameWireFixture } from '../support/gamewire';
import { registerTest } from '../support/pending';
import { makeWorldWire } from './harness';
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
  type AshfoxManifest,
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

const makeWetManifest = (id: string, heightMax: number, chunks: unknown[]): AshfoxWorldManifest =>
  makeWorldWire({
    id,
    size: 64,
    chunkSize: 32,
    chunksPerAxis: 2,
    heightMin: 0,
    heightMax,
    seaLevel: 2,
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 32,
      spacing: 1,
      decodeMin: 0,
      decodeMax: heightMax,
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
      weatherPresets: [
        {
          preset: 'clear',
          precipKind: 'none',
          climates: ['temperate'],
          fogMultiplier: 1,
          windSpeed: 2,
          precipIntensity: 0,
        },
        {
          preset: 'rain',
          precipKind: 'rain',
          climates: ['temperate'],
          fogMultiplier: 1.6,
          windSpeed: 7,
          precipIntensity: 0.72,
        },
      ],
      nightLights: [],
    },
    chunks,
  }) as unknown as AshfoxWorldManifest;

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
  const manifest = makeWetManifest('wet_test', 16, [
    {
      cx: 1,
      cz: 1,
      boundsMin: [0, 0, 0],
      boundsMax: [32, 16, 32],
      heightMin: 0,
      heightMax: 16,
      boxColliders: [{ min: [4, 4, 4], max: [12, 5, 12], kind: 'structure' }],
    },
  ]);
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

// Owned wet-exposure material variant reuse & automatic disposal + actor/armor/crowd/water lifecycle.
const testWetLifecycle = async (): Promise<void> => {
  const compileMat = (mat: THREE.MeshStandardMaterial) => {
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
  {
    const scene = new THREE.Scene();
    const sharedMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
    const mkPair = () => {
      const g = new THREE.Group();
      const gExp = new THREE.BoxGeometry(1, 1, 1);
      gExp.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(24 * 4), 4));
      g.add(
        new THREE.Mesh(gExp, sharedMat),
        new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sharedMat),
      );
      return g;
    };
    const atmo = createAshfoxWorldAtmosphere(scene);
    const root = new THREE.Group();
    scene.add(root);
    const [c1, c2] = [mkPair(), mkPair()];
    root.add(c1, c2);
    atmo.attach(root);
    atmo.setEnabled(true);
    const variant1 = (c1.children[1] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    let disposed = 0;
    variant1.addEventListener('dispose', () => (disposed += 1));
    assert.equal((c2.children[1] as THREE.Mesh).material, variant1);
    atmo.releaseRoot(c1);
    assert.equal(disposed, 0);
    atmo.releaseRoot(c2);
    assert.equal(disposed, 1);
    c1.removeFromParent();
    c2.removeFromParent();
    const reloaded = mkPair();
    root.add(reloaded);
    atmo.prepareRoot(reloaded);
    assert.notEqual((reloaded.children[1] as THREE.Mesh).material, variant1);
    atmo.releaseRoot(reloaded);
    atmo.dispose();
    sharedMat.dispose();
  }

  const scene = new THREE.Scene();
  const actorTplGeo = new THREE.BoxGeometry(0.6, 1.7, 0.6);
  const actorTplMat = new THREE.MeshStandardMaterial({ name: 'hero_mat' });
  const armorTplGeo = new THREE.BoxGeometry(0.4, 0.4, 0.4);
  const armorTplMat = new THREE.MeshStandardMaterial({ name: 'armor_mat' });
  const mkActorScene = (
    geo: THREE.BufferGeometry,
    mat: THREE.MeshStandardMaterial,
    withSocket: boolean,
  ) => {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(geo, mat));
    if (withSocket) {
      const mount = new THREE.Object3D();
      mount.name = 'anchor_chest';
      g.add(mount);
    }
    return g;
  };
  const terrainMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
  const mkWaterChunk = (hasExp: boolean) => {
    const g = new THREE.Group();
    const geo = new THREE.PlaneGeometry(4, 4);
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, 2, 0);
    if (hasExp) {
      geo.setAttribute(
        '_sky_edge',
        new THREE.BufferAttribute(
          new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
          4,
        ),
      );
    }
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ name: 'world_water' }));
    m.userData.ashfoxRole = 'water';
    g.add(m);
    if (hasExp) {
      const cave = geo.clone();
      cave.setAttribute(
        '_sky_edge',
        new THREE.BufferAttribute(
          new Float32Array([0.03, 0, 0, 0, 0.03, 0, 0, 0, 0.03, 0, 0, 0, 0.03, 0, 0, 0]),
          4,
        ),
      );
      const caveWater = new THREE.Mesh(
        cave,
        new THREE.MeshStandardMaterial({ name: 'world_water' }),
      );
      caveWater.userData.ashfoxRole = 'water';
      g.add(caveWater);
      const indoor = new THREE.BoxGeometry();
      indoor.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(24 * 4), 4));
      g.add(
        new THREE.Mesh(indoor, terrainMat),
        new THREE.Mesh(new THREE.BoxGeometry(), terrainMat),
      );
      const scatter = new THREE.InstancedMesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
        2,
      );
      scatter.userData.ashfoxRole = 'scatter_solid';
      scatter.setMatrixAt(0, new THREE.Matrix4().makeTranslation(8, 1.5, 8));
      scatter.setMatrixAt(1, new THREE.Matrix4().makeTranslation(20, 1.5, 20));
      g.add(scatter);
    }
    return g;
  };

  const assetsManifest = gameWireFixture([
    {
      id: 'hero',
      kind: 'model',
      model: 'hero.glb',
      crowd: {
        texture: 'hero.bat',
        meta: 'hero.bat.json',
        boneCount: 1,
        schemaVersion: 2,
        texelsPerBone: 3,
        width: 3,
        height: 1,
        fps: 10,
        format: 'rgba16f',
        clips: { idle: { id: 0, startRow: 0, frameCount: 1, durationSeconds: 1, loop: 'loop' } },
      },
    },
    { id: 'cuirass', kind: 'model', model: 'cuirass.glb' },
  ]) as unknown as AshfoxManifest;
  const split = new THREE.Mesh(actorTplGeo, [
    actorTplMat,
    new THREE.MeshStandardMaterial({ alphaTest: 0.5 }),
  ]);
  const runtime = createAshfoxRuntime({
    scene,
    manifest: assetsManifest,
    loader: {
      loadAsync: async (url: string) => {
        if (url.includes('hero'))
          return { scene: mkActorScene(actorTplGeo, actorTplMat, true).add(split), animations: [] };
        if (url.includes('cuirass'))
          return { scene: mkActorScene(armorTplGeo, armorTplMat, false), animations: [] };
        if (url.includes('c_0_0')) return { scene: mkWaterChunk(false), animations: [] };
        if (url.includes('c_1_1')) return { scene: mkWaterChunk(true), animations: [] };
        const hz = new THREE.Group();
        const hzGeo = new THREE.BoxGeometry(2, 1, 2);
        hzGeo.translate(4, 0, 4);
        hz.add(new THREE.Mesh(hzGeo, new THREE.MeshStandardMaterial()));
        return { scene: hz, animations: [] };
      },
    } as never,
  });
  const worldManifest = makeWetManifest('wet_life_test', 24, [
    { cx: 0, cz: 0, boundsMin: [-32, 0, -32], boundsMax: [0, 24, 0], heightMin: 0, heightMax: 24 },
    {
      cx: 1,
      cz: 1,
      boundsMin: [0, 0, 0],
      boundsMax: [32, 24, 32],
      heightMin: 0,
      heightMax: 24,
      boxColliders: [{ min: [4, 4, 4], max: [12, 5, 12], kind: 'structure' }],
    },
  ]);

  const world = await runtime.loadWorld('wet_life_test', {
    manifest: worldManifest,
    streamSidecars: false,
  });
  await checkCrowdWetTicks(runtime, world, scene);
  const c00 = (await world.loadChunk(0, 0))!;
  const c11 = (await world.loadChunk(1, 1))!;
  world.attachAtmosphere();

  const w00Mat = (c00.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
  const w11Mat = (c11.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
  const caveMat = (c11.root.children[1] as THREE.Mesh).material as THREE.ShaderMaterial;
  assert.equal(w00Mat.uniforms.uHasSkyExposure!.value, 0);
  assert.equal(w11Mat.uniforms.uHasSkyExposure!.value, 1);
  assert.equal(w00Mat.uniforms.uRainIntensity, w11Mat.uniforms.uRainIntensity);
  assert.equal(w00Mat.uniforms.uRainIntensity, caveMat.uniforms.uRainIntensity);
  assert.equal(caveMat.uniforms.uHasSkyAccess!.value, 1);
  assert.equal(caveMat.uniforms.uHasSkyExposure!.value, 1);
  assert.equal(w11Mat.uniforms.uHasSkyAccess!.value, 1);
  assert.equal(w00Mat.uniforms.uHasSkyAccess!.value, 0);

  const scatter = c11.root.children[4] as THREE.InstancedMesh;
  const scatterAttr = scatter.geometry.getAttribute('aAshfoxWetExposure');
  assert.deepEqual([scatterAttr.getX(0), scatterAttr.getX(1)], [0, 1]);
  let scatterDisposed = 0;
  let variantDisposed = 0;
  scatter.geometry.addEventListener('dispose', () => (scatterDisposed += 1));
  const terrainVariant = (c11.root.children[3] as THREE.Mesh).material as THREE.Material;
  terrainVariant.addEventListener('dispose', () => (variantDisposed += 1));
  world.unloadChunk(1, 1);
  assert.equal(variantDisposed, 1);
  assert.equal(scatterDisposed, 1);
  assert.equal(
    ((c00.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial).uniforms
      .uHasSkyExposure!.value,
    0,
  );

  const c11b = (await world.loadChunk(1, 1))!;
  assert.notEqual((c11b.root.children[3] as THREE.Mesh).material, terrainVariant);
  const newScatter = c11b.root.children[4] as THREE.InstancedMesh;
  assert.notEqual(newScatter.geometry, scatter.geometry);
  const rebuilt = newScatter.geometry.getAttribute('aAshfoxWetExposure');
  assert.deepEqual([rebuilt.getX(0), rebuilt.getX(1)], [0, 1]);
  assert.equal(
    ((c11b.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial).uniforms
      .uHasSkyExposure!.value,
    1,
  );
  assert.equal(
    ((c00.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial).uniforms
      .uHasSkyExposure!.value,
    0,
  );

  const actorA = await runtime.spawn('hero', { world, position: [8, 0.2, 8] });
  const actorB = await runtime.spawn('hero', { world, position: [20, 0.2, 20] });
  const armorA = (await actorA.equip('chest', 'cuirass'))!;
  const armorB = (await actorB.equip('chest', 'cuirass'))!;
  const parent = new THREE.Group();
  parent.position.set(8, 0.2, 8);
  scene.add(parent);
  const crowd = await runtime.createCrowd('hero', 2, {
    world,
    parent,
    batBuffer: new Uint16Array(12),
  });
  crowd.setTransform(0, [0, 0, 0]);
  crowd.setTransform(1, [12, 0, 12]);
  const otherWorld = await runtime.loadWorld('other', {
    manifest: {
      ...worldManifest,
      id: 'other',
      chunks: worldManifest.chunks.map((c) => ({ ...c, boxColliders: [] })),
    },
    streamSidecars: false,
  });
  await otherWorld.loadChunk(1, 1);
  assert.throws(() => otherWorld.bindDynamicEntity(actorA.root), /already has an owning world/);
  const actorC = await runtime.spawn('hero', { world: otherWorld, position: [8, 0.2, 8] });

  world.setWeather('rain');
  otherWorld.attachAtmosphere();
  otherWorld.setWetness({ surfaceWetness: 0.2 });
  world.update(20);
  runtime.update(0.1);

  const matA = (actorA.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  const matB = (actorB.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  const eqMatA = (armorA.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  const eqMatB = (armorB.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  assert.notEqual(matA, actorTplMat);
  assert.notEqual(matA, matB);
  assert.equal(actorTplGeo.getAttribute('_sky_edge'), undefined);
  assert.equal(armorTplGeo.getAttribute('_sky_edge'), undefined);
  assert.equal(matA.customProgramCacheKey(), matB.customProgramCacheKey());
  assert.equal(eqMatA.customProgramCacheKey(), eqMatB.customProgramCacheKey());

  const sC = compileMat(
    (actorC.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial,
  );
  assert.equal(sC.uniforms.uAshfoxEntitySkyExposure!.value, 1);
  assert.equal(sC.uniforms.uAshfoxSurfaceWetness!.value, 0.2);
  const [sA, sB, sEqA, sEqB] = [matA, matB, eqMatA, eqMatB].map(compileMat);
  assert.equal(sA!.uniforms.uAshfoxEntitySkyExposure!.value, 0);
  assert.equal(sEqA!.uniforms.uAshfoxEntitySkyExposure!.value, 0);
  assert.equal(sB!.uniforms.uAshfoxEntitySkyExposure!.value, 1);
  assert.equal(sEqB!.uniforms.uAshfoxEntitySkyExposure!.value, 1);
  const crowdExp = crowd.meshes[0]!.geometry.getAttribute(
    'aAshfoxWetExposure',
  ) as THREE.InstancedBufferAttribute;
  assert.deepEqual([crowdExp.getX(0), crowdExp.getX(1)], [0, 1]);

  const [verA, verEqA] = [matA.version, eqMatA.version];
  actorA.root.position.set(22, 0.2, 22);
  actorB.root.position.set(8, 0.2, 8);
  runtime.update(0.1);
  assert.equal(sA!.uniforms.uAshfoxEntitySkyExposure!.value, 1);
  assert.equal(sEqA!.uniforms.uAshfoxEntitySkyExposure!.value, 1);
  assert.equal(sB!.uniforms.uAshfoxEntitySkyExposure!.value, 0);
  assert.equal(sEqB!.uniforms.uAshfoxEntitySkyExposure!.value, 0);
  assert.equal(matA.version, verA);
  assert.equal(eqMatA.version, verEqA);

  let matADisposed = 0;
  matA.addEventListener('dispose', () => (matADisposed += 1));
  actorA.dispose();
  assert.equal(matADisposed, 1);
  otherWorld.dispose();
  assert.equal(actorC.lifecycleState, 'disposed');
  assert.notEqual(actorB.lifecycleState, 'disposed');
  world.dispose();
  runtime.dispose();
};

registerTest(
  testWorldRainCycle()
    .then(testWetLifecycle)
    .then(() =>
      console.log(
        'sdkwetworld: wetness chaining, roof occlusion, water coupling, rain cycle & actor/crowd lifecycle ok',
      ),
    ),
);
