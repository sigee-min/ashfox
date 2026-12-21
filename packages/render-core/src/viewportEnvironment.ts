import * as THREE from 'three';
import { applyWorldLens } from '../../library/sdk/three/core/worldIntent';
import type { ResolvedCamera } from '../../library/sdk/spec/camera';
import {
  createAshfoxWorldAtmosphere,
  registerSkyBakeOwner,
} from '../../../packages/library/sdk/three/adapters/v185';

export { registerSkyBakeOwner };
import type { LookQualityTier, ResolvedLook } from '../../../packages/library/sdk/spec/look';
import { atmosphereFromLook } from '../../../packages/library/sdk/spec/lookAtmosphere';
import { readResolvedLook } from '../../../packages/library/sdk/spec/lookWire';
import { deriveTimeStages } from '../../engine-core/src/compiler/world/atmoLook';

export interface StudioOptions {
  readonly resolvedCamera?: ResolvedCamera;
  readonly quality: LookQualityTier;
  readonly backdrop: 'sky' | 'neutral';
  readonly look: ResolvedLook;
}

/** GLTFLoader exposes document extras on the GLTF result, separately from node extras. */
export const glbLook = (gltf: {
  readonly userData: Record<string, unknown>;
}): ResolvedLook | undefined => {
  const look = (gltf.userData.ashfox as { look?: unknown } | undefined)?.look;
  return look === undefined ? undefined : readResolvedLook(look);
};

export const configureStudioRenderer = (renderer: THREE.WebGLRenderer): void => {
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  // The SDK installs the tier's PCSS filter on top of Three's standard shadow maps.
  renderer.shadowMap.type = THREE.PCFShadowMap;
};

const studioRoot = (look: ResolvedLook) => {
  const root = new THREE.Group();
  root.userData.worldMeta = {
    atmosphere: atmosphereFromLook(look),
    worldState: {
      defaultStage: look.anchorStage,
      timeStages: deriveTimeStages(look),
    },
  };
  return root;
};

export interface StudioEnvironment {
  readonly prepare: (object: THREE.Object3D) => void;
  readonly setCamera: (camera: THREE.Camera, intent: ResolvedCamera | undefined) => void;
  readonly render: (camera: THREE.Camera, delta?: number, subject?: THREE.Vector3) => void;
  readonly setBackdrop: (backdrop: StudioOptions['backdrop'], color?: THREE.Color) => void;
  readonly rebake: () => void;
  readonly dispose: () => void;
}

// worldAtmoMaterials clones materials via Three's clone() and immediately overwrites clone.userData;
// skip serializing userData textures (e.g. 4096x4608 __ashfoxNormalTex) through toDataURL during clone.
const withoutUserDataClone = (root: THREE.Object3D, run: () => void): void => {
  const restore: Array<() => void> = [];
  const seen = new Set<THREE.Material>();
  root.traverse((node) => {
    const raw = (node as THREE.Mesh).material;
    const mats = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      const hadOwn = Object.prototype.hasOwnProperty.call(mat, 'clone');
      const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(mat, 'clone') : undefined;
      const origClone = mat.clone;
      mat.clone = function (this: THREE.Material) {
        const prev = this.userData;
        this.userData = {};
        try {
          return origClone.call(this);
        } finally {
          this.userData = prev;
        }
      };
      restore.push(() => {
        if (prevDesc) Object.defineProperty(mat, 'clone', prevDesc);
        else delete (mat as { clone?: unknown }).clone;
      });
    }
  });
  try {
    run();
  } finally {
    for (let i = restore.length - 1; i >= 0; i -= 1) restore[i]!();
  }
};

/** One atmosphere bake per mounted look, shared across poses and sheet tiles. */
export const createStudioEnvironment = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  { quality, look, backdrop, resolvedCamera }: StudioOptions,
): StudioEnvironment => {
  configureStudioRenderer(renderer);
  const releaseSkyBake = registerSkyBakeOwner(renderer);
  const start = scene.children.length;
  let atmosphere: ReturnType<typeof createAshfoxWorldAtmosphere>;
  try {
    atmosphere = createAshfoxWorldAtmosphere(scene, renderer, { quality });
  } catch (error) {
    releaseSkyBake();
    throw error;
  }
  // The SDK adds its sky mesh and lights to its own group. Only hide the mesh,
  // leaving the cubemap bake, fog, shadows and material lighting intact.
  const group = scene.children[start];
  const sky = group?.children.find((child) => child instanceof THREE.Mesh);
  if (!group || !sky) {
    atmosphere.dispose();
    releaseSkyBake();
    throw new Error('Missing SDK sky');
  }
  const clearBackdrop = () => {
    if (!sky.visible) renderer.setClearColor(0, 0);
  };
  const setBackdrop: StudioEnvironment['setBackdrop'] = (mode, color) => {
    sky.visible = mode === 'sky';
    scene.background = sky.visible ? null : (color ?? null);
    clearBackdrop();
  };
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    atmosphere.dispose();
    releaseSkyBake();
  };
  try {
    const setCamera: StudioEnvironment['setCamera'] = (view, intent) => {
      resolvedCamera = intent;
      if (intent) applyWorldLens(view, intent);
    };
    setCamera(camera, resolvedCamera);
    atmosphere.attach(studioRoot(look), camera);
    atmosphere.setEnabled(true);
    // Lambert diffuse divides incident irradiance by pi; keep ground radiance sky-independent.
    const fill = group.children.find((child) => child instanceof THREE.HemisphereLight);
    if (!fill) throw new Error('Missing SDK sky fill');
    // Angle the studio fill so vertical faces retain shape at night.
    fill.position.set(1, 1, 0);
    const [r, g, b] = look.bounce.skyRgb;
    const peak = Math.max(r, g, b);
    if (peak <= 0) {
      fill.color.setRGB(0, 0, 0);
    } else {
      const intensity = Math.PI * peak;
      fill.groundColor.multiplyScalar(fill.intensity / intensity);
      fill.intensity = intensity;
      fill.color.setRGB(r / peak, g / peak, b / peak);
    }
    setBackdrop(backdrop);
    const prepared = new WeakSet<THREE.Object3D>();
    return {
      prepare(object) {
        if (prepared.has(object)) return;
        withoutUserDataClone(object, () => atmosphere.prepareRoot(object));
        prepared.add(object);
      },
      setCamera,
      render(view, delta = 0) {
        atmosphere.update(view, delta);
        const ev = resolvedCamera?.exposure.targetEv ?? look.exposureEv ?? 0;
        const prevExposure = renderer.toneMappingExposure;
        renderer.toneMappingExposure = 2 ** ev;
        try {
          renderer.render(scene, view);
        } finally {
          renderer.toneMappingExposure = prevExposure;
        }
      },
      setBackdrop,
      rebake: () => {
        const background = scene.background;
        atmosphere.rebake();
        scene.background = background;
        clearBackdrop();
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
};

export const fitDirectionalShadowBounds = (scene: THREE.Scene, bounds: THREE.Box3): void => {
  if (bounds.isEmpty()) return;
  const target = bounds.getCenter(new THREE.Vector3());
  const span = Math.max(bounds.getSize(new THREE.Vector3()).length() * 0.85, 3.5);
  for (const child of scene.children) {
    if (!(child instanceof THREE.DirectionalLight && child.castShadow)) continue;
    child.shadow.camera.left = -span;
    child.shadow.camera.right = span;
    child.shadow.camera.top = span;
    child.shadow.camera.bottom = -span;
    child.shadow.camera.near = 0.1;
    child.shadow.camera.far = Math.max(24, span * 4.5);
    child.shadow.bias = -0.0005;
    child.shadow.normalBias = 0.018;
    child.shadow.camera.updateProjectionMatrix();
    child.position.copy(target).add(new THREE.Vector3(span * 0.56, span * 1.04, -span * 0.72));
    child.target.position.copy(target);
    child.target.updateMatrixWorld();
  }
};

const radialDiscTextures = new Map<
  string,
  { readonly texture: THREE.CanvasTexture; refs: number }
>();

const acquireRadialDiscTexture = (stops: readonly (readonly [number, string])[]) => {
  const key = JSON.stringify(stops);
  const existing = radialDiscTextures.get(key);
  if (existing) {
    existing.refs += 1;
    return { key, texture: existing.texture };
  }
  const canvas = window.document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Contact shadow canvas is unavailable.');
  const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  radialDiscTextures.set(key, { texture, refs: 1 });
  return { key, texture };
};

const releaseRadialDiscTexture = (key: string): void => {
  const entry = radialDiscTextures.get(key);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  radialDiscTextures.delete(key);
  entry.texture.dispose();
};

const radialDiscMaterial = (stops: readonly (readonly [number, string])[]) => {
  const { key, texture } = acquireRadialDiscTexture(stops);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  return { material, releaseMap: () => releaseRadialDiscTexture(key) };
};

const groundLayer = (
  group: THREE.Group,
  material: THREE.MeshBasicMaterial | THREE.ShadowMaterial,
  geometry: (footprint: number) => THREE.BufferGeometry,
  offset: number,
  releaseMap?: () => void,
) => {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.receiveShadow = material instanceof THREE.ShadowMaterial;
  group.add(mesh);
  let previous = 0;
  return {
    update(center: THREE.Vector3, y: number, footprint: number) {
      mesh.position.set(center.x, y + offset, center.z);
      // Keep the original vertex rounding. Scaling a unit mesh changes edge pixels.
      if (previous === footprint) return;
      mesh.geometry.dispose();
      mesh.geometry = geometry(footprint);
      previous = footprint;
    },
    dispose() {
      mesh.geometry.dispose();
      if (releaseMap) releaseMap();
      else if (material instanceof THREE.MeshBasicMaterial) material.map?.dispose();
      material.dispose();
    },
  };
};

const groundLayers = (group: THREE.Group, stage: boolean) => {
  const layers = [];
  if (stage) {
    const floor = radialDiscMaterial([
      [0, 'rgba(46, 54, 68, 0.55)'],
      [0.55, 'rgba(34, 41, 52, 0.24)'],
      [1, 'rgba(23, 27, 32, 0)'],
    ]);
    layers.push(
      groundLayer(
        group,
        floor.material,
        (size) => new THREE.CircleGeometry(size * 1.6, 48),
        -0.001,
        floor.releaseMap,
      ),
    );
  }
  const contact = radialDiscMaterial([
    [0, 'rgba(5, 8, 13, 0.34)'],
    [0.55, 'rgba(5, 8, 13, 0.14)'],
    [1, 'rgba(5, 8, 13, 0)'],
  ]);
  layers.push(
    groundLayer(
      group,
      contact.material,
      (size) => new THREE.CircleGeometry(size * 0.72, 48),
      0.001,
      contact.releaseMap,
    ),
  );
  const receiver = new THREE.ShadowMaterial({ color: '#05080d', opacity: 0.36, depthWrite: false });
  layers.push(
    groundLayer(group, receiver, (size) => new THREE.PlaneGeometry(size * 3.2, size * 3.2), 0),
  );
  return layers;
};

/** Canonical studio ground contact Y for grounded (|min.y| <= 0.08) vs elevated bounds. */
export const groundContactY = (bounds: THREE.Box3): number =>
  bounds.min.y >= -0.08 && bounds.min.y <= 0.08 ? -0.002 : bounds.min.y - 0.003;

/** Keep shadow programs and radial textures alive as the subject changes pose. */
export const createGroundContactShadow = (
  bounds: THREE.Box3,
  options?: { readonly studioStage?: boolean },
) => {
  const object = new THREE.Group();
  object.name = 'ashfoxGroundContactShadow';
  let layers: ReturnType<typeof groundLayers> | undefined;
  const update = (box: THREE.Box3) => {
    object.visible = !box.isEmpty();
    if (!object.visible) return;
    layers ??= groundLayers(object, options?.studioStage ?? false);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const footprint = Math.max(size.x, size.z, 1.5);
    const y = groundContactY(box);
    for (const layer of layers) layer.update(center, y, footprint);
  };
  update(bounds);
  return {
    object,
    update,
    dispose() {
      for (const layer of layers ?? []) layer.dispose();
    },
  };
};
