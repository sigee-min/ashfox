import * as THREE from 'three';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
} from '../../../library/sdk/three/adapters/v185';
import type { LookQualityTier, ResolvedLook } from '../../../library/sdk/spec/look';
import { atmosphereFromLook } from '../../../library/sdk/spec/lookAtmosphere';
import { readResolvedLook } from '../../../library/sdk/spec/lookWire';
import { deriveTimeStages } from '../../engine-core/src/compiler/world/atmoLook';

export interface StudioOptions {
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
  renderer.toneMapping = THREE.NoToneMapping;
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
  readonly render: (camera: THREE.Camera, delta?: number) => void;
  readonly setBackdrop: (backdrop: StudioOptions['backdrop'], color?: THREE.Color) => void;
  readonly rebake: () => void;
  readonly dispose: () => void;
}

export const createViewportAtmosphere = (
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  quality: LookQualityTier,
) => {
  const start = scene.children.length;
  const atmosphere = createAshfoxWorldAtmosphere(scene, renderer, { quality });
  // The SDK adds its sky mesh and lights to its own group. Only hide the mesh,
  // leaving the cubemap bake, fog, shadows and material lighting intact.
  const group = scene.children[start];
  const sky = group?.children.find((child) => child instanceof THREE.Mesh);
  if (!group || !sky) {
    atmosphere.dispose();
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
  const applyBounce = (look: ResolvedLook) => applyStudioBounce(group, look);
  return { atmosphere, setBackdrop, applyBounce, clearBackdrop };
};

// Isolated subjects have no surrounding geometry or baked world light. Keep the SDK
// sky fill at least as bright as the authored bounce before the grade clips shadows.
// Three's Lambert diffuse response divides incident irradiance by pi.
const applyStudioBounce = (group: THREE.Object3D, look: ResolvedLook): void => {
  const fill = group.children.find((child) => child instanceof THREE.HemisphereLight);
  if (!fill) throw new Error('Missing SDK sky fill');
  // Angle the studio fill so vertical faces retain shape at night.
  fill.position.set(1, 1, 0);
  const [r, g, b] = look.bounce.skyRgb;
  const scale = (Math.PI * 2 ** look.exposureEv) / fill.intensity;
  fill.color.setRGB(
    Math.max(fill.color.r, r * scale),
    Math.max(fill.color.g, g * scale),
    Math.max(fill.color.b, b * scale),
  );
};

/** One atmosphere bake and post chain per mounted look, shared across poses and sheet tiles. */
export const createStudioEnvironment = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  { quality, look, backdrop }: StudioOptions,
): StudioEnvironment => {
  configureStudioRenderer(renderer);
  const { atmosphere, setBackdrop, applyBounce, clearBackdrop } = createViewportAtmosphere(
    scene,
    renderer,
    quality,
  );
  const post = createAshfoxWorldPost(renderer, scene, {
    quality,
    alpha: 'coverage',
  });
  const dispose = () => {
    post.dispose();
    atmosphere.dispose();
  };
  try {
    atmosphere.attach(studioRoot(look), camera);
    atmosphere.setEnabled(true);
    applyBounce(look);
    post.setEnabled(true);
    setBackdrop(backdrop);
    const prepared = new WeakSet<THREE.Object3D>();
    return {
      prepare(object) {
        if (prepared.has(object)) return;
        atmosphere.prepareRoot(object);
        prepared.add(object);
      },
      render(view, delta = 0) {
        atmosphere.update(view, delta);
        post.render(view, delta);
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

const createRadialDiscTexture = (stops: readonly (readonly [number, string])[]): THREE.Texture => {
  const canvas = window.document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Contact shadow canvas is unavailable.');
  const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
};

const addRadialDiscMesh = (
  group: THREE.Group,
  disposables: { dispose: () => void }[],
  radius: number,
  y: number,
  cx: number,
  cz: number,
  stops: readonly (readonly [number, string])[],
): void => {
  const texture = createRadialDiscTexture(stops);
  const geometry = new THREE.CircleGeometry(radius, 48);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(cx, y, cz);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  group.add(mesh);
  disposables.push(texture, geometry, material);
};

interface GroundContactShadow {
  readonly object: THREE.Group;
  readonly dispose: () => void;
}

const createShadowReceiver = (center: THREE.Vector3, groundY: number, footprint: number) => {
  const shadowGeometry = new THREE.PlaneGeometry(footprint * 3.2, footprint * 3.2);
  const shadowMaterial = new THREE.ShadowMaterial({
    color: '#05080d',
    opacity: 0.36,
    depthWrite: false,
  });
  const shadowMesh = new THREE.Mesh(shadowGeometry, shadowMaterial);
  shadowMesh.rotation.x = -Math.PI / 2;
  shadowMesh.position.set(center.x, groundY, center.z);
  shadowMesh.receiveShadow = true;
  shadowMesh.castShadow = false;
  return shadowMesh;
};

/** Creates a subtle contact shadow receiver + optional studio floor disc beneath bounds.min.y. */
export const createGroundContactShadow = (
  bounds: THREE.Box3,
  options?: { readonly studioStage?: boolean },
): GroundContactShadow => {
  const object = new THREE.Group();
  object.name = 'ashfoxGroundContactShadow';
  if (bounds.isEmpty()) return { object, dispose: () => {} };
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const footprint = Math.max(size.x, size.z, 1.5);
  const groundY = bounds.min.y >= -0.08 && bounds.min.y <= 0.08 ? -0.002 : bounds.min.y - 0.003;
  const disposables: { dispose: () => void }[] = [];

  if (options?.studioStage) {
    addRadialDiscMesh(object, disposables, footprint * 1.6, groundY - 0.001, center.x, center.z, [
      [0, 'rgba(46, 54, 68, 0.55)'],
      [0.55, 'rgba(34, 41, 52, 0.24)'],
      [1, 'rgba(23, 27, 32, 0)'],
    ]);
  }
  addRadialDiscMesh(object, disposables, footprint * 0.72, groundY + 0.001, center.x, center.z, [
    [0, 'rgba(5, 8, 13, 0.34)'],
    [0.55, 'rgba(5, 8, 13, 0.14)'],
    [1, 'rgba(5, 8, 13, 0)'],
  ]);

  const shadowMesh = createShadowReceiver(center, groundY, footprint);
  object.add(shadowMesh);
  disposables.push(shadowMesh.geometry, shadowMesh.material);

  return {
    object,
    dispose: () => {
      for (const item of disposables) item.dispose();
    },
  };
};
