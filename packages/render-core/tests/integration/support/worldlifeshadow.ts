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

/** Runs a two-frame silhouette/shadow parity & motion check on a live life controller. */
interface ShadowCheckSpec {
  readonly lifeMeta: AshfoxWorldLifeMeta;
  readonly kitMeta: unknown;
  readonly bounds: number;
  readonly pos: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly dt2: number;
}
type ShadowFrameFn = (
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  scene: THREE.Scene,
  camera: THREE.OrthographicCamera,
  life: ReturnType<typeof createWorldLifeController>,
  elapsed: number,
) => Uint8Array;
const runShadowCheck = async (
  manifestUrl: string,
  spec: ShadowCheckSpec,
  capture: ShadowFrameFn,
): Promise<void> => {
  const kit = await loadResidentKit(manifestUrl, spec.kitMeta);
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  const life = createWorldLifeController(scene, spec.lifeMeta, { npcs: kit });
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  const target = new THREE.WebGLRenderTarget(SIDE, SIDE);
  renderer.setClearColor(0, 0);
  renderer.setRenderTarget(target);
  const b = spec.bounds;
  const camera = new THREE.OrthographicCamera(-b, b, b, -b, 0.1, b * 6);
  camera.position.set(...spec.pos);
  camera.lookAt(...spec.target);
  try {
    assertShadowMotion(
      capture(renderer, target, scene, camera, life, 0),
      capture(renderer, target, scene, camera, life, spec.dt2),
    );
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
    life.dispose();
    renderer.dispose();
  }
};

/** Compare the actual rasterized animal silhouette with its directional shadow caster. */
const auditAnimalShadow = async (
  manifestUrl: string,
  animal: Animal | undefined,
  flock: Flock | undefined,
): Promise<void> => {
  const fixture = animalShadowFixture(animal, flock);
  const bird = !animal;
  const meshName = bird ? 'ashfoxWorldBirds' : 'ashfoxWorldLife_' + animal?.species;
  const spec = {
    lifeMeta: fixture,
    kitMeta: fixture,
    bounds: 1.8,
    pos: [3, 2, 5],
    target: [0, 0.6, 0],
    dt2: 0.55,
  } as const;
  await runShadowCheck(manifestUrl, spec, (renderer, target, scene, camera, life, elapsed) => {
    const body = life.group.getObjectByName(meshName);
    if (!(body instanceof THREE.InstancedMesh) || !body.customDepthMaterial) {
      throw new Error('Missing BAT shadow caster');
    }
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
    const shadow = readSilhouette(renderer, target, scene, camera, body.customDepthMaterial);
    assertShadowMask(visible, shadow);
    return shadow;
  });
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
  await auditAnimalShadow(
    manifestUrl,
    manifest.worldState?.life?.animals[0],
    manifest.worldState?.life?.flocks[0],
  );
  const lifeMeta = {
    residentModels: archetypes,
    residents: residentShadowFixture(archetypes),
    ambientEmitters: [],
    flocks: [],
    animals: [],
  };
  const spec = {
    lifeMeta,
    kitMeta: { residentModels: archetypes },
    bounds: 4.8,
    pos: [5, 6, 9],
    target: [0, 0.9, 0],
    dt2: 0.33,
  } as const;
  await runShadowCheck(manifestUrl, spec, (renderer, target, scene, camera, life, dt) => {
    life.update(dt, 'noon');
    if (life.agents.filter((a) => a.present && a.activity === 'tend_field').length !== 30)
      throw new Error('All 30 resident actors must be visible and working');
    const visible = readSilhouette(renderer, target, scene, camera, null);
    if (renderer.info.render.calls > 12)
      throw new Error(`${renderer.info.render.calls} real NPC draw calls`);
    const shadow = readNpcShadow(renderer, target, scene, camera);
    assertShadowMask(visible, shadow);
    return shadow;
  });
};

/** Actual browser depth silhouette parity for animated animals and compiled NPC sidecars. */
export const auditLifeShadow = async (manifestUrl: string): Promise<void> => {
  await auditResidentShadows(manifestUrl);
};
