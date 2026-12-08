import * as THREE from 'three';

export type ViewportEnvironmentId = 'studio' | 'day' | 'evening' | 'night';

export interface ViewportEnvironment {
  id: ViewportEnvironmentId;
  background: THREE.Color | THREE.Texture;
  fog: THREE.Fog;
  dispose: () => void;
}

const createGradientTexture = (
  top: string,
  middle: string,
  bottom: string,
): THREE.CanvasTexture => {
  const canvas = window.document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 256;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Sky canvas is unavailable.');
  const gradient = context.createLinearGradient(0, 0, 0, canvas.height);
  gradient.addColorStop(0, top);
  gradient.addColorStop(0.58, middle);
  gradient.addColorStop(1, bottom);
  context.fillStyle = gradient;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  return texture;
};

export const createViewportEnvironment = (id: ViewportEnvironmentId): ViewportEnvironment => {
  let background: THREE.Color | THREE.Texture;
  let fog: THREE.Fog;

  if (id === 'studio') {
    background = new THREE.Color('#171b20');
    // Studio is the inspection environment: even the largest authored demo
    // must keep its far-side face, eyes, and silhouette readable.
    fog = new THREE.Fog('#171b20', 320, 640);
  } else if (id === 'day') {
    background = createGradientTexture('#4389d2', '#80bcef', '#d9eeff');
    fog = new THREE.Fog('#c7e1f4', 140, 280);
  } else if (id === 'evening') {
    background = createGradientTexture('#4b3a73', '#c96f68', '#f2b36f');
    fog = new THREE.Fog('#c38a7b', 140, 280);
  } else {
    background = createGradientTexture('#050812', '#111d36', '#2b3d59');
    fog = new THREE.Fog('#17243a', 140, 280);
  }

  return {
    id,
    background,
    fog,
    dispose: () => {
      if (background instanceof THREE.Texture) background.dispose();
    },
  };
};

const STUDIO_ENVIRONMENT_INTENSITY = 0.52;

const STUDIO_RENDERER_CONFIG = Object.freeze({
  toneMapping: THREE.NeutralToneMapping,
  toneMappingExposure: 0.9,
});

interface StudioLightingProfile {
  readonly hemisphereSky: string;
  readonly hemisphereGround: string;
  readonly hemisphereIntensity: number;
  readonly keyColor: string;
  readonly keyIntensity: number;
  readonly keyPosition: readonly [number, number, number];
  readonly fillColor: string;
  readonly fillIntensity: number;
  readonly fillPosition: readonly [number, number, number];
  readonly rimColor: string;
  readonly rimIntensity: number;
  readonly rimPosition: readonly [number, number, number];
}

export const STUDIO_LIGHTING_PROFILE: StudioLightingProfile = Object.freeze({
  hemisphereSky: '#e6efff',
  hemisphereGround: '#2c3340',
  hemisphereIntensity: 0.48,
  keyColor: '#fff3e0',
  keyIntensity: 1.55,
  keyPosition: [14, 26, -18] as const,
  fillColor: '#cfe0ff',
  fillIntensity: 0.28,
  fillPosition: [-16, 12, -12] as const,
  rimColor: '#dcebff',
  rimIntensity: 0.35,
  rimPosition: [-12, 18, 18] as const,
});

/**
 * Structure capture variants. Day is the studio profile itself so structure
 * sheets light exactly like model captures, the dev viewer and landing thumbs;
 * twilight only retints and rebalances the same rig.
 */
export const STRUCTURE_LIGHTING_PROFILES = Object.freeze({
  day: STUDIO_LIGHTING_PROFILE,
  twilight: Object.freeze({
    ...STUDIO_LIGHTING_PROFILE,
    hemisphereSky: '#7a96dc',
    hemisphereGround: '#3c3252',
    hemisphereIntensity: 0.78,
    keyColor: '#c0d6ff',
    keyIntensity: 1.35,
    fillColor: '#809ad8',
    fillIntensity: 0.42,
    rimColor: '#9fb4e8',
    rimIntensity: STUDIO_LIGHTING_PROFILE.rimIntensity,
  }),
} satisfies Record<'day' | 'twilight', StudioLightingProfile>);

/** Object names of the studio rig; the profile applier and tests find lights by these. */
const STUDIO_LIGHT_NAMES = Object.freeze({
  hemisphere: 'ashfoxStudioHemisphere',
  key: 'ashfoxStudioKey',
  fill: 'ashfoxStudioFill',
  rim: 'ashfoxStudioRim',
});

/** Applies calibrated neutral tone mapping, exposure, sRGB output, and shadow defaults. */
export const configureStudioRendererTone = (renderer: THREE.WebGLRenderer): void => {
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = STUDIO_RENDERER_CONFIG.toneMapping;
  renderer.toneMappingExposure = STUDIO_RENDERER_CONFIG.toneMappingExposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
};

const requireStudioLight = <T extends THREE.Light>(
  scene: THREE.Scene,
  name: string,
  kind: new (...args: never[]) => T,
): T => {
  const light = scene.getObjectByName(name);
  if (!(light instanceof kind)) throw new Error(`Studio light rig is missing ${name}.`);
  return light;
};

/** Applies a lighting profile's colours, intensities and fill/rim placement to the studio rig. */
export const applyStudioLightingProfile = (scene: THREE.Scene, p: StudioLightingProfile): void => {
  const hemi = requireStudioLight(scene, STUDIO_LIGHT_NAMES.hemisphere, THREE.HemisphereLight);
  hemi.color.set(p.hemisphereSky);
  hemi.groundColor.set(p.hemisphereGround);
  hemi.intensity = p.hemisphereIntensity;
  const key = requireStudioLight(scene, STUDIO_LIGHT_NAMES.key, THREE.DirectionalLight);
  key.color.set(p.keyColor);
  key.intensity = p.keyIntensity;
  const fill = requireStudioLight(scene, STUDIO_LIGHT_NAMES.fill, THREE.DirectionalLight);
  fill.color.set(p.fillColor);
  fill.intensity = p.fillIntensity;
  fill.position.set(p.fillPosition[0], p.fillPosition[1], p.fillPosition[2]);
  const rim = requireStudioLight(scene, STUDIO_LIGHT_NAMES.rim, THREE.DirectionalLight);
  rim.color.set(p.rimColor);
  rim.intensity = p.rimIntensity;
  rim.position.set(p.rimPosition[0], p.rimPosition[1], p.rimPosition[2]);
};

interface StudioLightRig {
  readonly hemisphere: THREE.HemisphereLight;
  readonly key: THREE.DirectionalLight;
  readonly fill: THREE.DirectionalLight;
  readonly rim: THREE.DirectionalLight;
}

const disposeLightShadow = (obj: THREE.Object3D): void => {
  if (!(
    obj instanceof THREE.DirectionalLight ||
    obj instanceof THREE.PointLight ||
    obj instanceof THREE.SpotLight
  )) {
    return;
  }
  obj.shadow.map?.dispose();
  obj.shadow.map = null;
  obj.shadow.mapPass?.dispose();
  obj.shadow.mapPass = null;
};

/** Disposes all shadow render targets (`shadow.map` and `shadow.mapPass`) under `root`. */
export const disposeViewportLighting = (root: THREE.Object3D): void => {
  root.traverse(disposeLightShadow);
};

const removeExistingStudioLights = (scene: THREE.Scene): void => {
  const names = new Set<string>(Object.values(STUDIO_LIGHT_NAMES));
  for (let i = scene.children.length - 1; i >= 0; i -= 1) {
    const child = scene.children[i]!;
    if (!names.has(child.name)) continue;
    disposeLightShadow(child);
    scene.remove(child);
  }
};

/**
 * The single studio rig factory: capture, structure sheets, the dev viewer,
 * the landing viewer and landing thumbnails all light through this rig.
 */
export const addViewportLighting = (scene: THREE.Scene): StudioLightRig => {
  removeExistingStudioLights(scene);
  const p = STUDIO_LIGHTING_PROFILE;
  const hemi = new THREE.HemisphereLight();
  hemi.name = STUDIO_LIGHT_NAMES.hemisphere;
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight();
  keyLight.name = STUDIO_LIGHT_NAMES.key;
  keyLight.position.set(p.keyPosition[0], p.keyPosition[1], p.keyPosition[2]);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 0.1;
  keyLight.shadow.camera.far = 120;
  keyLight.shadow.camera.left = -28;
  keyLight.shadow.camera.right = 28;
  keyLight.shadow.camera.top = 32;
  keyLight.shadow.camera.bottom = -10;
  keyLight.shadow.bias = -0.0006;
  keyLight.shadow.normalBias = 0.02;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight();
  fillLight.name = STUDIO_LIGHT_NAMES.fill;
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight();
  rimLight.name = STUDIO_LIGHT_NAMES.rim;
  scene.add(rimLight);
  applyStudioLightingProfile(scene, p);
  return { hemisphere: hemi, key: keyLight, fill: fillLight, rim: rimLight };
};

const createStudioDomeTexture = (): THREE.CanvasTexture => {
  const canvas = window.document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 256;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Studio dome canvas is unavailable.');
  const gradient = context.createLinearGradient(0, 0, 0, canvas.height);
  gradient.addColorStop(0, '#cfd8e6');
  gradient.addColorStop(0.5, '#8c98ab');
  gradient.addColorStop(1, '#555e6c');
  context.fillStyle = gradient;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
};

const addStudioCycloramaDome = (
  envScene: THREE.Scene,
  disposables: { dispose: () => void }[],
): void => {
  const domeTexture = createStudioDomeTexture();
  const domeGeometry = new THREE.SphereGeometry(40, 32, 24);
  const domeMaterial = new THREE.MeshBasicMaterial({
    map: domeTexture,
    side: THREE.BackSide,
    toneMapped: false,
  });
  envScene.add(new THREE.Mesh(domeGeometry, domeMaterial));
  disposables.push(domeTexture, domeGeometry, domeMaterial);
};

const addStudioSoftboxPanel = (
  envScene: THREE.Scene,
  disposables: { dispose: () => void }[],
  color: string,
  intensity: number,
  size: readonly [number, number, number],
  pos: readonly [number, number, number],
): void => {
  const geom = new THREE.BoxGeometry(size[0], size[1], size[2]);
  const mat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(color).multiplyScalar(intensity),
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.set(pos[0], pos[1], pos[2]);
  envScene.add(mesh);
  disposables.push(geom, mat);
};

const studioPmremByRenderer = new WeakMap<THREE.WebGLRenderer, THREE.PMREMGenerator>();

const getStudioPmremGenerator = (renderer: THREE.WebGLRenderer): THREE.PMREMGenerator => {
  const existing = studioPmremByRenderer.get(renderer);
  if (existing) return existing;
  const created = new THREE.PMREMGenerator(renderer);
  studioPmremByRenderer.set(renderer, created);
  return created;
};

/** Disposes and evicts the cached studio PMREMGenerator for `renderer` (e.g., on context loss/dispose). */
export const resetStudioEnvironmentCache = (renderer: THREE.WebGLRenderer): void => {
  const existing = studioPmremByRenderer.get(renderer);
  if (!existing) return;
  existing.dispose();
  studioPmremByRenderer.delete(renderer);
};

/**
 * The single studio IBL authority: capture surfaces, the dev viewer and the
 * landing viewer all bake reflections from this cyclorama + softbox scene.
 */
export const createStudioEnvironmentMap = (
  renderer: THREE.WebGLRenderer,
): THREE.WebGLRenderTarget => {
  const pmrem = getStudioPmremGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color('#8c98ab');
  const disposables: { dispose: () => void }[] = [];
  addStudioCycloramaDome(envScene, disposables);
  addStudioSoftboxPanel(envScene, disposables, '#fff5e6', 3.4, [12, 0.5, 12], [4, 9, -4]);
  addStudioSoftboxPanel(envScene, disposables, '#dce9ff', 2.2, [10, 8, 0.5], [-8, 4, -6]);
  addStudioSoftboxPanel(envScene, disposables, '#e4eefc', 1.8, [0.5, 8, 12], [9, 3, 4]);
  addStudioSoftboxPanel(envScene, disposables, '#6c7686', 1.2, [18, 0.5, 18], [0, -8, 0]);
  const target = pmrem.fromScene(envScene, 0.04);
  for (const item of disposables) item.dispose();
  return target;
};

/** Applies an already baked studio IBL target to `scene` at the calibrated intensity. */
export const applyStudioEnvironmentTarget = (
  scene: THREE.Scene,
  target: THREE.WebGLRenderTarget,
): void => {
  scene.environment = target.texture;
  scene.environmentIntensity = STUDIO_ENVIRONMENT_INTENSITY;
};

/** Bakes the studio IBL and applies it to `scene`; returns the target for disposal. */
export const applyStudioEnvironment = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
): THREE.WebGLRenderTarget => {
  const target = createStudioEnvironmentMap(renderer);
  applyStudioEnvironmentTarget(scene, target);
  return target;
};

/** Tightens the casting key light shadow frustum around the subject bounds. */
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
  object.add(shadowMesh);
  disposables.push(shadowGeometry, shadowMaterial);

  return {
    object,
    dispose: () => {
      for (const item of disposables) item.dispose();
    },
  };
};
