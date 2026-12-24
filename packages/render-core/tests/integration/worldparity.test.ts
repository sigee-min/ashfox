import assert from 'node:assert/strict';
import * as THREE from 'three';
import { atmosphereFromLook } from '../../../library/sdk/spec/lookAtmosphere';
import { puddleTargetFor } from '../../../library/sdk/spec/wetness';
import {
  createAshfoxRuntime,
  type AshfoxWorldHandle,
  type AshfoxWorldStateMeta,
} from '../../../library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from '../../../engine-core/tests/project/worldwirefix';
import { testWorldLook } from '../../../engine-core/tests/support/look';
import { resolveWorldObservationLook } from '../../src/observation/contract';
import { captureWorldState } from '../../src/captureStages';

const PARITY_LOOK = testWorldLook({
  id: 'parity_world',
  look: 'golden_hour',
} as never);
const PARITY_WORLD_STATE: AshfoxWorldStateMeta = captureWorldState(
  {
    defaultStage: 'noon',
    timeStages: [
      {
        stage: 'noon',
        sunElevationDeg: 62,
        sunAzimuthDeg: 180,
        skyColor: '#6da5e8',
        horizonColor: '#c9dcf5',
        fogColor: '#b7cde8',
        fogDensity: 0.0022,
        ambientRgb: [0.58, 0.62, 0.7],
      },
      {
        stage: 'night',
        sunElevationDeg: -16,
        sunAzimuthDeg: 315,
        skyColor: '#0e1428',
        horizonColor: '#262f59',
        fogColor: '#1d2547',
        fogDensity: 0.0034,
        ambientRgb: [0.26, 0.31, 0.5],
      },
    ],
    weatherPresets: [
      {
        preset: 'clear',
        climates: ['temperate'],
        fogMultiplier: 1,
        windSpeed: 1.4,
        precipIntensity: 0,
        precipKind: 'none',
        precipPreset: '',
      },
      {
        preset: 'rain',
        climates: ['temperate'],
        fogMultiplier: 1.6,
        windSpeed: 4.8,
        precipIntensity: 0.8,
        precipKind: 'rain',
        precipPreset: 'rain',
      },
    ],
    nightLights: [
      {
        id: 'street_0',
        sourceKind: 'prop',
        fixture: 'street_lamp',
        position: [12, 3.2, 8],
        color: '#ffd18c',
        intensity: 6,
        radius: 18,
      },
    ],
    interiorLights: [
      {
        id: 'indoor_0',
        sourceKind: 'prop',
        fixture: 'interior',
        position: [0, 3.0, -2],
        color: '#ffc773',
        intensity: 5,
        radius: 14,
        enclosure: { min: [-6, 0, -6], max: [6, 8, 6] },
      },
    ],
  },
  PARITY_LOOK,
);

const PARITY_MANIFEST = {
  ...WORLD_WIRE_FIXTURE,
  id: 'parity_world',
  size: 128,
  chunkSize: 64,
  chunksPerAxis: 2,
  chunks: [
    [0, 0, [-64, 0, -64], [0, 24, 0], [-6, 0, -6], [0, 8, 0]],
    [1, 0, [0, 0, -64], [64, 24, 0], [0, 0, -6], [6, 8, 0]],
    [0, 1, [-64, 0, 0], [0, 24, 64], [-6, 0, 0], [0, 8, 6]],
    [1, 1, [0, 0, 0], [64, 24, 64], [0, 0, 0], [6, 8, 6]],
  ].map(([cx, cz, boundsMin, boundsMax, cMin, cMax]) => ({
    cx,
    cz,
    boundsMin,
    boundsMax,
    heightMin: 0,
    heightMax: 24,
    boxColliders: [{ kind: 'structure', min: cMin, max: cMax }],
  })),
  settlements: [
    {
      placements: [{ structure: 'lodge', position: [0, 0, 0] as const, facingDeg: 0 }],
    },
  ],
  waterFlowSpeed: 3,
  water: [
    {
      id: 'sea',
      kind: 'ocean',
      preset: 'open_ocean',
      extinctionPerMeter: [0.5, 0.1, 0.05] as const,
      shoreExtinctionPerMeter: [0.6, 0.25, 0.2] as const,
      scatterAlbedo: [0.06, 0.052, 0.03] as const,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.06,
      toksvigDistMeters: 38,
      toksvigRoughnessGain: 0.28,
      refractionStrength: 1.4,
      causticStrength: 1.8,
      foamStyle: 'contact',
      foamStrength: 0,
      foamBandWidthM: 0.38,
      foamPersistenceS: 1.8,
      foamColor: [0.88, 0.94, 0.98] as const,
      waveLengthM: 13.5,
      waveAmplitudeM: 0.08,
      waveSteepness: 0.54,
      rippleSlope: 0.065,
      flowSpeedMps: 0.45,
      clarity: 0.4,
      godRayStrength: 0.35,
      underwaterClarity: 0.75,
    },
  ],
  worldState: PARITY_WORLD_STATE,
};

const makeMockGltf = (url: string) => {
  const group = new THREE.Group();
  if (url.includes('lodge')) {
    const interior = Object.assign(new THREE.Group(), {
      name: 'lodge_interior',
      userData: { ashfoxRole: 'interior_props' },
    });
    interior.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    group.add(interior);
  } else {
    group.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    if (url.includes('c_0_0')) {
      const wm = new THREE.MeshStandardMaterial({ name: 'world_water' });
      wm.userData.ashfoxWater = { bodyIndex: 0, flowSpeed: 3 };
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), wm);
      mesh.name = 'chunk_0_0_water';
      group.add(mesh);
    }
  }
  return { scene: group, animations: [] } as never;
};

const makeCamera = (x: number, y: number, z: number) => {
  const cam = new THREE.PerspectiveCamera(60, 1.6, 0.25, 256);
  cam.position.set(x, y, z);
  cam.lookAt(x, y, z - 10);
  cam.updateMatrixWorld(true);
  return cam;
};

const snapshotWorldView = (scene: THREE.Scene, world: AshfoxWorldHandle) => {
  const weather = world.weather!;
  const stats = weather.getStats();
  let activePointLights = 0;
  scene.traverse((o) => {
    if (o instanceof THREE.PointLight && o.intensity > 0) activePointLights += 1;
  });
  return {
    activeWeather: world.activeWeather,
    activeStage: world.activeTimeStage,
    weatherKind: stats.kind,
    visibleParticles: stats.visibleParticles,
    drawCalls: stats.drawCalls,
    wetness: world.getWetness(),
    fogDensity: Number((scene.fog instanceof THREE.FogExp2 ? scene.fog.density : 0).toFixed(6)),
    outdoorExposure: world.queryWetExposureAt(20, 2, 20),
    indoorExposure: world.queryWetExposureAt(0, 2, 0),
    outdoorOccluded: weather.isOccludedAt(20, 2, 20),
    indoorOccluded: weather.isOccludedAt(0, 2, 0),
    activePointLights,
  };
};

const applyView = (
  world: AshfoxWorldHandle,
  stage: 'noon' | 'night',
  weather: 'clear' | 'rain',
  camera: THREE.PerspectiveCamera,
) => {
  world.setTimeStage(stage);
  world.setWeather(weather);
  const look = resolveWorldObservationLook({
    weather,
    wetness: weather === 'rain' ? 0.85 : 0,
    rain: weather === 'rain' ? 0.8 : 0,
  });
  world.setWetness({
    surfaceWetness: look.wetness,
    rainIntensity: look.rain,
    puddleCoverage: puddleTargetFor(look.wetness),
  });
  world.updateStill(camera, 1);
};

const testCliSdkParity = async (): Promise<void> => {
  const loadView = async (cli: boolean) => {
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      quality: 'high',
      loader: { loadAsync: async (u) => makeMockGltf(u) },
    });
    const world = await runtime.loadWorld('parity_world', {
      manifest: PARITY_MANIFEST as never,
      structures: { lodge: 'structures/lodge.glb' },
      streamSidecars: false,
      enableAtmosphere: false,
    });
    await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
    if (cli) {
      world.root.userData.worldMeta = {
        ...(world.root.userData.worldMeta as Record<string, unknown>),
        atmosphere: atmosphereFromLook(PARITY_LOOK),
        worldState: captureWorldState(PARITY_WORLD_STATE, PARITY_LOOK),
      };
    }
    return { scene, runtime, world };
  };
  const [sdk, cli] = await Promise.all([loadView(false), loadView(true)]);
  try {
    const outdoorCam = makeCamera(20, 2, 20);
    const indoorCam = makeCamera(0, 2, 0);
    const farCam = makeCamera(90, 2, 90);
    for (const [stage, weather, cam] of [
      ['noon', 'rain', outdoorCam],
      ['noon', 'rain', indoorCam],
      ['noon', 'clear', outdoorCam],
      ['night', 'clear', indoorCam],
    ] as const) {
      applyView(sdk.world, stage, weather, cam);
      applyView(cli.world, stage, weather, cam);
      assert.deepEqual(
        snapshotWorldView(cli.scene, cli.world),
        snapshotWorldView(sdk.scene, sdk.world),
      );
    }
    const readWaterUniforms = (world: AshfoxWorldHandle) => {
      const mesh = world.root.getObjectByName('chunk_0_0_water') as THREE.Mesh;
      const u = (mesh.material as THREE.ShaderMaterial).uniforms;
      return {
        motion: u.uMotionSpeed!.value,
        flow: u.uFlowSpeed!.value,
        clarity: u.uClarity!.value,
        wave: u.uWaveAmplitude!.value,
        refraction: u.uRefraction!.value,
        foam: u.uFoamStrength!.value,
        caustics: u.uCausticsStrength!.value,
      };
    };
    const expectedWater = {
      motion: 3,
      flow: 0.45,
      clarity: 0.4,
      wave: 0.08,
      refraction: 1.4,
      foam: 0,
      caustics: 1.8,
    };
    assert.deepEqual(readWaterUniforms(sdk.world), expectedWater);
    assert.deepEqual(readWaterUniforms(cli.world), expectedWater);
    assert.equal(sdk.world.root.getObjectByName('lodge_interior')?.visible, true);
    applyView(sdk.world, 'night', 'clear', farCam);
    assert.equal(sdk.world.root.getObjectByName('lodge_interior')?.visible, false);
  } finally {
    sdk.world.dispose();
    cli.world.dispose();
    sdk.runtime.dispose();
    cli.runtime.dispose();
  }
};

const testBoundaryStreamingAndCancellation = async (): Promise<void> => {
  const scene = new THREE.Scene();
  let nowMs = 0;
  let failChunk10 = true;
  const runtime = createAshfoxRuntime({
    scene,
    loader: {
      loadAsync: async (url) => {
        if (failChunk10 && url.includes('c_1_0.glb')) throw new Error('transient');
        return makeMockGltf(url);
      },
    },
  });
  try {
    const world = await runtime.loadWorld('boundary_world', {
      manifest: PARITY_MANIFEST as never,
      streamSidecars: false,
      enableAtmosphere: false,
      now: () => nowMs,
    });
    const loaded = () =>
      world
        .getLoadedChunks()
        .map((c) => `${c.cx}_${c.cz}`)
        .sort();
    await world.streamAround([-32, 2, -32], 20);
    assert.deepEqual(loaded(), ['0_0']);
    await world.streamAround([0, 2, -32], 20);
    assert.deepEqual(loaded(), ['0_0']);
    failChunk10 = false;
    nowMs = 1500;
    await world.streamAround([56, 2, -32], 20);
    assert.deepEqual(loaded(), ['1_0']);
    world.dispose();
  } finally {
    runtime.dispose();
  }

  const cancelScene = new THREE.Scene();
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const cancelRuntime = createAshfoxRuntime({
    scene: cancelScene,
    loader: { loadAsync: async (u) => (await gate, makeMockGltf(u)) },
  });
  try {
    const pending = cancelRuntime.loadWorld('cancelled_world', {
      manifest: PARITY_MANIFEST as never,
      signal: controller.signal,
      streamSidecars: false,
      enableAtmosphere: false,
    });
    controller.abort();
    release();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(cancelScene.children.length, 0);
  } finally {
    cancelRuntime.dispose();
  }
};

void (async () => {
  await testCliSdkParity();
  await testBoundaryStreamingAndCancellation();
  console.log('render-core CLI/SDK world parity & streaming tests ok');
})();
