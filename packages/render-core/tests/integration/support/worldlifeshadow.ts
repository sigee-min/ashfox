import { assertShadowMask, assertShadowMotion } from './shadowmask';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { disposeGlbTree } from '../../../../../packages/render-core/src/glbLoad';
import {
  createWorldLifeController,
  loadWorldNpcKit,
  worldModelBindings,
  prepareAshfoxTemplate,
  resolveRelUrl,
  type AshfoxWorldManifest,
  type AshfoxWorldLifeMeta,
} from '../../../../../packages/library/sdk/three/adapters/v185';

const SIDE = 96;

const readSilhouette = (
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  scene: THREE.Scene,
  camera: THREE.Camera,
  material: THREE.Material | null,
): Uint8Array => {
  scene.overrideMaterial = material;
  renderer.render(scene, camera);
  const rgba = new Uint8Array(SIDE * SIDE * 4);
  renderer.readRenderTargetPixels(target, 0, 0, SIDE, SIDE, rgba);
  return Uint8Array.from({ length: SIDE * SIDE }, (_, i) =>
    rgba.subarray(i * 4, i * 4 + 4).some(Boolean) ? 1 : 0,
  );
};

type Animal = AshfoxWorldLifeMeta['animals'][number];
type Flock = AshfoxWorldLifeMeta['flocks'][number];
function animalShadowFixture(
  animal: Animal | undefined,
  flock: Flock | undefined,
): AshfoxWorldLifeMeta {
  return {
    residentModels: [],
    residents: [],
    ambientEmitters: [],
    animals: !animal
      ? []
      : [
          {
            id: 'capture_animal',
            species: animal.species,
            scale: animal.scale,
            feed: animal.feed,
            speedMps: 0.6,
            loops: [
              {
                stages: ['noon'],
                points: [
                  [0, 0, 0],
                  [0, 0, 0.2],
                  [0, 0, 0],
                ],
                stops: [{ at: 0, activity: 'forage', facingDeg: 90, dwellS: 300 }],
              },
            ],
          },
        ],
    flocks:
      !animal && flock
        ? [
            {
              id: 'capture_flock',
              model: flock.model,
              center: [0, 0, 0],
              radius: 10,
              count: 1,
              stages: ['noon'],
            },
          ]
        : [],
  };
}

/** Compare the actual rasterized animal silhouette with its directional shadow caster. */
const auditAnimalShadow = async (
  manifestUrl: string,
  animal: Animal | undefined,
  flock: Flock | undefined,
): Promise<void> => {
  const species = animal?.species;
  const fixture = animalShadowFixture(animal, flock);
  const kit = await loadResidentKit(manifestUrl, fixture);
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  const bird = !animal;
  const life = createWorldLifeController(scene, fixture, { npcs: kit });
  const body = life.group.getObjectByName(bird ? 'ashfoxWorldBirds' : 'ashfoxWorldLife_' + species);
  if (!(body instanceof THREE.InstancedMesh) || !body.customDepthMaterial) {
    life.dispose();
    throw new Error('Missing BAT shadow caster');
  }
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  const target = new THREE.WebGLRenderTarget(SIDE, SIDE);
  renderer.setClearColor(0, 0);
  renderer.setRenderTarget(target);
  const camera = new THREE.OrthographicCamera(-1.8, 1.8, 1.8, -1.8, 0.1, 12);
  camera.position.set(3, 2, 5);
  camera.lookAt(0, 0.6, 0);

  const frame = (elapsed: number): Uint8Array => {
    life.update(elapsed, 'noon');
    if (bird) {
      const matrix = new THREE.Matrix4();
      body.getMatrixAt(0, matrix);
      const center = new THREE.Vector3().setFromMatrixPosition(matrix);
      camera.position.copy(center).add(new THREE.Vector3(3, 2, 5));
      camera.lookAt(center);
      camera.zoom = 2;
      camera.updateProjectionMatrix();
    }
    const visible = readSilhouette(renderer, target, scene, camera, null);
    const shadow = readSilhouette(renderer, target, scene, camera, body.customDepthMaterial!);
    assertShadowMask(visible, shadow);
    return shadow;
  };

  try {
    const head = frame(0);
    const grazing = frame(0.55);
    assertShadowMotion(head, grazing);
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
    life.dispose();
    renderer.dispose();
  }
};

const readNpcShadow = (
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  scene: THREE.Scene,
  camera: THREE.Camera,
): Uint8Array => {
  const restore: (() => void)[] = [];
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.InstancedMesh) || !obj.customDepthMaterial) return;
    const { material, customDepthMaterial: depth } = obj;
    obj.material = Array.isArray(material) ? material.map((m) => (m.visible ? depth : m)) : depth;
    restore.push(() => {
      obj.material = material;
    });
  });
  try {
    return readSilhouette(renderer, target, scene, camera, null);
  } finally {
    for (const reset of restore) reset();
  }
};

const loadResidentKit = (manifestUrl: string, life: unknown) => {
  const decoder = (
    MeshoptModule as { MeshoptDecoder?: Parameters<GLTFLoader['setMeshoptDecoder']>[0] }
  ).MeshoptDecoder;
  const loader = new GLTFLoader().setMeshoptDecoder(decoder ?? null);
  loader.register((parser) => {
    parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
    return { name: 'life_shadow_textures' };
  });
  return loadWorldNpcKit(worldModelBindings(life), {
    resolve: (rel) => resolveRelUrl(rel, manifestUrl),
    fetchFn: fetch,
    acquire: async (url) => {
      const gltf = await loader.loadAsync(url);
      prepareAshfoxTemplate(gltf.scene);
      return gltf;
    },
    release: (template) => disposeGlbTree(template.scene),
  });
};

const residentShadowFixture = (archetypes: readonly string[]): AshfoxWorldLifeMeta['residents'] => {
  return Array.from({ length: 30 }, (_, i) => {
    const point = [(i % 6) - 2.5, 0, Math.floor(i / 6) - 2] as const;
    return {
      id: `shadow_${i}`,
      trade: 'farmer',
      carry: 'night' as const,
      speedMps: 1.1,
      model: archetypes[i % archetypes.length]!,
      loops: [
        {
          stages: ['noon'],
          points: [point, point],
          stops: [{ at: 0, activity: 'tend_field', facingDeg: 0, dwellS: 300 }],
        },
      ],
    };
  });
};

const auditResidentShadows = async (manifestUrl: string): Promise<void> => {
  const manifest = (await (await fetch(manifestUrl)).json()) as AshfoxWorldManifest;
  const archetypes = manifest.worldState?.life?.residentModels ?? [];
  if (archetypes.length < 2) throw new Error('Expected multiple real resident archetypes');
  const animal = manifest.worldState?.life?.animals[0];
  await auditAnimalShadow(manifestUrl, animal, manifest.worldState?.life?.flocks[0]);
  const kit = await loadResidentKit(manifestUrl, { residentModels: archetypes });
  const residents = residentShadowFixture(archetypes);
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  const life = createWorldLifeController(
    scene,
    { residentModels: archetypes, residents, ambientEmitters: [], flocks: [], animals: [] },
    { npcs: kit },
  );
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  const target = new THREE.WebGLRenderTarget(SIDE, SIDE);
  renderer.setClearColor(0, 0);
  renderer.setRenderTarget(target);
  const camera = new THREE.OrthographicCamera(-4.8, 4.8, 4.8, -4.8, 0.1, 24);
  camera.position.set(5, 6, 9);
  camera.lookAt(0, 0.9, 0);
  const frame = (dt: number): Uint8Array => {
    life.update(dt, 'noon');
    if (life.agents.filter((a) => a.present && a.activity === 'tend_field').length !== 30)
      throw new Error('All 30 resident actors must be visible and working');
    const visible = readSilhouette(renderer, target, scene, camera, null);
    if (renderer.info.render.calls > 12)
      throw new Error(`${renderer.info.render.calls} real NPC draw calls`);
    const shadow = readNpcShadow(renderer, target, scene, camera);
    assertShadowMask(visible, shadow);
    return shadow;
  };
  try {
    const initial = frame(0);
    const posed = frame(0.33);
    assertShadowMotion(initial, posed);
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
    life.dispose();
    renderer.dispose();
  }
};

/** Actual browser depth silhouette parity for animated animals and compiled NPC sidecars. */
export const auditLifeShadow = async (manifestUrl: string): Promise<void> => {
  await auditResidentShadows(manifestUrl);
};
