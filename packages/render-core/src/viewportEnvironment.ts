import * as THREE from 'three';
import type { StudioOptions } from './observation/contract';
import { LightProbeGrid } from 'three/examples/jsm/lighting/LightProbeGrid.js';
import { LookPostOutput } from './lookPost';
import { lampChromaticity } from '../../library/sdk/three/core/worldInteriorLighting';
import { applyWorldLens } from '../../library/sdk/three/core/worldIntent';
import type { ResolvedCamera } from '../../library/sdk/spec/camera';
import {
  computeRenderedSceneBounds,
  createAshfoxWorldAtmosphere,
  registerSkyBakeOwner,
} from '../../../packages/library/sdk/three/adapters/v185';

export { registerSkyBakeOwner };
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
  type ResolvedLook,
} from '../../../packages/library/sdk/spec/look';
import { createRegionalPrograms } from '../../library/sdk/three/core/regionalPrograms';
import { getWorldSunVisibilityPass } from '../../library/sdk/three/core/sunVisibility';
import {
  prepareStudioSky,
  studioSkyKeys,
  type AshfoxAerialUniforms,
} from '../../../packages/library/sdk/three/core/worldAtmo';
import { atmosphereFromLook } from '../../../packages/library/sdk/spec/lookAtmosphere';
import { readResolvedLook } from '../../../packages/library/sdk/spec/lookWire';
import { deriveTimeStages } from '../../engine-core/src/compiler/world/atmoLook';
import { isThreeStandardMaterial } from './threeGuards';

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

const studioRoot = (look: ResolvedLook, quality: LookQualityTier) => {
  const root = new THREE.Group();
  // Equivalent wire records can arrive in different property orders.
  const key = JSON.stringify([quality, look], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((name) => [name, value[name]]),
        )
      : value,
  );
  studioSkyKeys.set(root, key);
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
const prepareStudioMaterials = (root: THREE.Object3D, run: () => void) => {
  const restore: Array<() => void> = [];
  const seen = new Set<THREE.Material>();
  let hasEffects = false;
  let receivesSun = false;
  root.traverse((node) => {
    const raw = (node as THREE.Mesh).material;
    const mats = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      hasEffects ||= Boolean(mat.userData.ashfoxEffect);
      receivesSun ||= mat instanceof THREE.MeshStandardMaterial;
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
    return { hasEffects, receivesSun };
  } finally {
    for (let i = restore.length - 1; i >= 0; i -= 1) restore[i]!();
  }
};

/** WebGL2 guarantees 16 fragment samplers; the sun map, probe atlas and surface maps use the rest. */
const RESERVED_SAMPLERS = 10;
/** Surface programs unroll every lamp: four per pass compile several times faster than thirteen. */
const LAMPS_PER_PASS = 4;
/** Bake budget. Probes sit on block centres, at odd block spacing once a volume needs more. */
const MAX_PROBES = 512;

interface EnclosedSubject {
  readonly root: THREE.Object3D;
  readonly bounds: THREE.Box3;
  readonly materials: readonly THREE.Material[];
  /** Strongest first; every pass renders its share with real occlusion. */
  readonly lights: readonly THREE.PointLight[];
}

const readEnclosedSubject = (root: THREE.Object3D): EnclosedSubject => {
  const materials = new Set<THREE.Material>();
  const lights: THREE.PointLight[] = [];
  root.traverse((obj) => {
    if (obj instanceof THREE.PointLight) lights.push(obj);
    if (!(obj instanceof THREE.Mesh)) return;
    const list: THREE.Material[] = [obj.material].flat();
    obj.castShadow = !list.some((material) => material.transparent);
    for (const material of list) {
      material.shadowSide = THREE.DoubleSide;
      materials.add(material);
    }
    // Probes and real lamps are the one sky occlusion and lamp light; the engine's flood-filled
    // estimates of both would stack on them.
    const access = obj.geometry.getAttribute('_sky_edge');
    if (access) {
      for (let i = 0; i < access.count; i += 1) access.setX(i, 1);
      access.needsUpdate = true;
    }
    const blockLight = obj.geometry.getAttribute('_light_st');
    if (blockLight) {
      for (let i = 0; i < blockLight.count; i += 1) blockLight.setXY(i, 0, 0);
      blockLight.needsUpdate = true;
    }
  });
  for (const light of lights) {
    light.castShadow = true;
    // The emitting fixture surrounds its own light; occluders start outside it.
    light.shadow.camera.near = 0.35;
    light.shadow.bias = -0.002;
    light.shadow.normalBias = 0.02;
  }
  root.updateMatrixWorld(true);
  return {
    root,
    bounds: computeRenderedSceneBounds(root),
    materials: [...materials],
    lights: lights.sort((a, b) => b.intensity - a.intensity),
  };
};

const fitSunShadow = (sun: THREE.DirectionalLight, bounds: THREE.Box3, mapSize: number) => {
  const { center, radius } = bounds.getBoundingSphere(new THREE.Sphere());
  // Every atmosphere update places the sun along the look's resolved direction from the origin.
  const direction = sun.position.clone().normalize();
  sun.position.copy(center).addScaledVector(direction, radius * 2);
  sun.target.position.copy(center);
  sun.target.updateMatrixWorld();
  sun.updateMatrixWorld();
  sun.castShadow = true;
  sun.shadow.mapSize.setScalar(mapSize);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.018;
  Object.assign(sun.shadow.camera, {
    left: -radius,
    right: radius,
    top: radius,
    bottom: -radius,
    near: 0.1,
    far: radius * 4,
  });
  sun.shadow.camera.updateProjectionMatrix();
};

const createProbeGrid = (bounds: THREE.Box3, blockOrigin: THREE.Vector3): LightProbeGrid => {
  const box = bounds.clone().expandByScalar(0.5);
  // Node transforms dequantize vertices in doubles (5.000000000000001); the GPU draws float32.
  for (const v of [box.min, box.max]) v.fromArray(v.toArray().map(Math.fround));
  const centre = blockOrigin.clone().addScalar(0.5);
  for (let spacing = 1; ; spacing += 2) {
    const lo = box.min.clone().sub(centre).divideScalar(spacing).floor();
    const hi = box.max.clone().sub(centre).divideScalar(spacing).ceil();
    const count = hi.clone().sub(lo).addScalar(1);
    if (count.x * count.y * count.z > MAX_PROBES) continue;
    const size = hi.clone().sub(lo).multiplyScalar(spacing);
    const grid = new LightProbeGrid(size.x, size.y, size.z, count.x, count.y, count.z);
    grid.position
      .copy(lo)
      .add(hi)
      .multiplyScalar(spacing / 2)
      .add(centre);
    return grid;
  }
};

/**
 * Probes keep diffuse irradiance only, so they bake against diffuse stand-ins: the same light, with
 * no second compile of the surface program. Double-sided, so a probe inside a wall sees that wall
 * and not the lit world behind its culled back faces.
 */
const withDiffuseStandIns = (root: THREE.Object3D, exposure: number, run: () => void): void => {
  const standIns = new Map<THREE.MeshStandardMaterial, THREE.MeshLambertMaterial>();
  const standIn = (source: THREE.MeshStandardMaterial): THREE.MeshLambertMaterial => {
    const known = standIns.get(source);
    if (known) return known;
    const { map, color, emissive, emissiveMap, emissiveIntensity, vertexColors } = source;
    const { alphaTest, transparent, opacity, depthWrite, clippingPlanes } = source;
    const created = new THREE.MeshLambertMaterial({
      ...{ map, color, emissive, emissiveMap, vertexColors },
      emissiveIntensity: emissiveIntensity * exposure,
      ...{ alphaTest, transparent, opacity, depthWrite, clippingPlanes },
      side: THREE.DoubleSide,
      shadowSide: THREE.DoubleSide,
    });
    // Where blocks touch, the dark back face of the enclosing block must win the
    // depth tie with the lit front face of its neighbour, regardless of draw order.
    created.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
        gl_FragColor.rgb *= float(gl_FrontFacing);
        gl_FragDepth = gl_FragCoord.z - (gl_FrontFacing ? 0.0 : EPSILON);`,
      );
    };
    standIns.set(source, created);
    return created;
  };
  const restore: (() => void)[] = [];
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const own = obj.material;
    obj.material = Array.isArray(own) ? own.map(standIn) : standIn(own);
    restore.push(() => (obj.material = own));
  });
  try {
    run();
  } finally {
    for (const undo of restore) undo();
    for (const material of standIns.values()) material.dispose();
  }
};

const createAdditivePass = () => {
  const material = new THREE.ShaderMaterial({
    uniforms: { map: { value: null } },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader:
      'uniform sampler2D map;' +
      'void main() { gl_FragColor = vec4(texelFetch(map, ivec2(gl_FragCoord.xy), 0).rgb, 0.0); }',
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1000;
  return mesh;
};

/** Shows `size` lamps, so every pass runs one program; returns those an earlier pass counted. */
const showLamps = (lights: readonly THREE.PointLight[], from: number, size: number) => {
  const start = Math.max(0, Math.min(from, lights.length - size));
  lights.forEach((light, i) => (light.visible = i >= start && i < start + size));
  return lights.slice(start, from);
};

type Override = <T extends object, K extends keyof T>(target: T, key: K, value: T[K]) => void;

/** Further passes add lamp light only. The primary pass owns emission and sky reflections. */
const isolateLampLight = (materials: readonly THREE.Material[], override: Override): void => {
  for (const material of materials) {
    if (isThreeStandardMaterial(material)) {
      override(material, 'emissiveIntensity', 0);
      if (material.envMap) override(material, 'envMapIntensity', 0);
    } else override(material as THREE.MeshBasicMaterial, 'color', new THREE.Color(0));
  }
};

// A rebake replaces the sky texture. Only panes sample it directly, since probes light the room.
const bindEnclosedSky = (
  scene: THREE.Scene,
  subject: EnclosedSubject,
  previous: THREE.Texture | null,
) => {
  const sky = scene.environment ?? previous;
  scene.environment = null;
  for (const material of subject.materials) {
    if (material.userData.ashfoxPane && isThreeStandardMaterial(material)) material.envMap = sky;
  }
  const aerial = scene.userData.__ashfoxAerial as AshfoxAerialUniforms;
  aerial.uAerialFogDensity.value = aerial.uAerialMistDensity.value = 0;
  return sky;
};

/**
 * Lights a model only through real openings and emitters: shadowed sun and lamps, sky and bounce
 * from a probe bake of the actual geometry. Only dielectric panes reflect the sky map.
 */
const createEnclosedRig = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  atmosphere: THREE.Object3D,
  sky: THREE.Mesh,
  quality: LookQualityTier,
  look: ResolvedLook,
) => {
  if (!(sky.material instanceof THREE.ShaderMaterial)) throw new Error('Missing sky shader');
  const cloudEye: THREE.Vector3 = sky.material.uniforms.uCloudCamPos!.value;
  const shadowMaps = Math.max(1, renderer.capabilities.maxTextures - RESERVED_SAMPLERS);
  const budget = Math.min(LAMPS_PER_PASS, shadowMaps);
  const linear = { type: THREE.HalfFloatType };
  const batch = new THREE.WebGLRenderTarget(1, 1, linear);
  const sum = new THREE.WebGLRenderTarget(1, 1, { ...linear, depthBuffer: false });
  const add = createAdditivePass();
  scene.add(add);
  // Stands in for the probes in further passes: hiding the grid would compile a second program.
  const unlit = new THREE.Data3DTexture(new Uint8Array(4), 1, 1, 1);
  unlit.needsUpdate = true;
  const candela = new WeakMap<THREE.PointLight, number>();
  const subjects = new WeakMap<THREE.Object3D, EnclosedSubject>();
  let paneSky = scene.environment;
  // One probe volume lives in the scene, so no earlier subject lights the next bake.
  let baked: { subject: EnclosedSubject; key: string; grid: LightProbeGrid } | undefined;
  const discardProbes = (): void => {
    baked?.grid.removeFromParent();
    baked?.grid.dispose();
    baked = undefined;
  };

  const bake = (subject: EnclosedSubject, key: string): void => {
    discardProbes();
    const origin = subject.root.userData.ashfoxBlockOrigin ?? [0, 0, 0];
    const grid = createProbeGrid(subject.bounds, new THREE.Vector3(...origin));
    baked = { subject, key, grid };
    scene.add(grid);
    // The probes' diffuse stand-ins leave room for every shadow map at once.
    showLamps(subject.lights, 0, shadowMaps);
    // LightProbeGrid freezes scene transforms. Each cube face must draw the sky from
    // its probe's eye, independently of the view that first requested this bake.
    const beforeSky = sky.onBeforeRender;
    const skyPosition = sky.position.clone();
    const viewer = cloudEye.clone();
    sky.onBeforeRender = (...args) => {
      args[2].getWorldPosition(cloudEye);
      atmosphere.worldToLocal(sky.position.copy(cloudEye));
      sky.updateMatrixWorld();
      beforeSky.apply(sky, args);
    };
    const skyShown = sky.visible;
    const background = scene.background;
    sky.visible = true;
    scene.background = null;
    add.visible = false;
    try {
      withDiffuseStandIns(subject.root, scene.userData.__ashfoxPreExposure, () =>
        grid.bake(renderer, scene, { cubemapSize: 8, near: 0.05, far: 5000, bounces: 0 }),
      );
    } finally {
      sky.onBeforeRender = beforeSky;
      sky.position.copy(skyPosition);
      sky.updateMatrixWorld();
      cloudEye.copy(viewer);
      sky.visible = skyShown;
      scene.background = background;
      showLamps(subject.lights, 0, budget);
    }
  };

  /** Lamps past one pass add their occluded light in further passes; none leak or drop. */
  const addOverflow = (subject: EnclosedSubject, sun: THREE.Light, view: THREE.Camera): void => {
    add.visible = false;
    if (subject.lights.length <= budget) return;
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    batch.setSize(size.x, size.y);
    sum.setSize(size.x, size.y);
    const clear = renderer.getClearColor(new THREE.Color());
    const alpha = renderer.getClearAlpha();
    const restore: (() => void)[] = [];
    const override = <T extends object, K extends keyof T>(target: T, key: K, value: T[K]) => {
      const previous = target[key];
      target[key] = value;
      restore.push(() => (target[key] = previous));
    };
    override(sun, 'intensity', 0);
    override(sky, 'visible', false);
    override(baked!.grid, 'texture', unlit);
    override(scene, 'background', null);
    isolateLampLight(subject.materials, override);
    const uniform = add.material.uniforms.map!;
    try {
      renderer.setClearColor(0, 0);
      renderer.setRenderTarget(sum);
      renderer.clear();
      for (let from = budget; from < subject.lights.length; from += budget) {
        for (const light of showLamps(subject.lights, from, budget))
          override(light, 'intensity', 0);
        add.visible = false;
        renderer.setRenderTarget(batch);
        renderer.render(scene, view);
        add.visible = true;
        uniform.value = batch.texture;
        renderer.setRenderTarget(sum);
        renderer.autoClear = false;
        renderer.render(add, view);
        renderer.autoClear = true;
      }
      uniform.value = sum.texture;
    } finally {
      renderer.setRenderTarget(null);
      renderer.setClearColor(clear, alpha);
      for (const undo of restore) undo();
      showLamps(subject.lights, 0, budget);
    }
  };

  return {
    prepare(root: THREE.Object3D): void {
      const subject = readEnclosedSubject(root);
      for (const light of subject.lights) {
        lampChromaticity(light.color);
        candela.set(light, light.intensity);
      }
      subjects.set(root, subject);
    },
    prepareFrame(view: THREE.PerspectiveCamera, fixed: boolean): boolean {
      const subject = subjects.get(scene.children.find((child) => subjects.has(child))!);
      const sun = atmosphere.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight;
      if (!subject) throw new Error('Enclosed rendering needs a prepared subject in the scene');
      const exposure = scene.userData.__ashfoxPreExposure;
      for (const light of subject.lights) light.intensity = candela.get(light)! * exposure;
      const inside = subject.bounds.containsPoint(view.position);
      const moonlit = !inside && look.anchorStage === 'night';
      fitSunShadow(sun, subject.bounds, LOOK_QUALITY_TIERS[quality].csmMapSize);
      paneSky = bindEnclosedSky(scene, subject, paneSky);
      // A build replay moves its cut; the occluders are baked again every four blocks of it.
      const plane = subject.materials[0]?.clippingPlanes?.[0];
      const key = `${exposure}/${plane ? Math.floor(plane.constant / 4) : ''}`;
      if (baked?.subject !== subject || baked.key !== key) bake(subject, key);
      addOverflow(subject, sun, view);
      return inside || (moonlit && !fixed);
    },
    dispose(): void {
      discardProbes();
      add.removeFromParent();
      add.geometry.dispose();
      add.material.dispose();
      batch.dispose();
      sum.dispose();
      unlit.dispose();
    },
  };
};

const hasFixedExposure = (camera?: ResolvedCamera) =>
  camera?.preset === 'fixed_exposure' || Boolean(camera?.exposure.evCompensation);

type StudioMount = StudioEnvironment & {
  enable(active: boolean): void;
  prewarm(
    programs: ReturnType<typeof createRegionalPrograms>,
    subject: THREE.Object3D,
  ): Promise<unknown>;
};

const stagedStudios = new WeakMap<
  THREE.Scene,
  {
    renderer: THREE.WebGLRenderer;
    look: ResolvedLook;
    quality: LookQualityTier;
    studio: StudioMount;
  }
>();

export const createStudioEnvironment = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: StudioOptions,
): StudioEnvironment => {
  const ready = stagedStudios.get(scene);
  if (
    ready?.renderer === renderer &&
    ready.look === options.look &&
    ready.quality === options.quality
  ) {
    stagedStudios.delete(scene);
    ready.studio.enable(true);
    ready.studio.setBackdrop(options.backdrop);
    return ready.studio;
  }
  return mountStudio(renderer, scene, camera, options);
};

/** Link the actual subject, lights and shadow casters. No renderer state crosses an await. */
export async function prepareStudioLighting(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  object: THREE.Object3D,
  look: ResolvedLook,
  quality: LookQualityTier,
  signal: AbortSignal,
  borrow: (run: (r: THREE.WebGLRenderer) => void) => Promise<void>,
) {
  const root = studioRoot(look, quality);
  const lease = await prepareStudioSky(renderer, root, signal, borrow);
  const programs = createRegionalPrograms(renderer, scene, signal);
  let studio: StudioMount | undefined;
  const cancel = () => {
    if (stagedStudios.get(scene)?.studio === studio) stagedStudios.delete(scene);
    studio?.dispose();
  };
  try {
    let passes: Promise<unknown> | undefined;
    await borrow((drawing) => {
      signal.throwIfAborted();
      if (drawing !== renderer) throw new Error('Studio renderer changed during preparation');
      lease.value.life.signal.throwIfAborted();
      studio = mountStudio(renderer, scene, camera, { look, quality, backdrop: 'sky' }, root);
      try {
        studio.prepare(object);
        passes = studio.prewarm(programs, object);
      } finally {
        studio.enable(false);
      }
    });
    await Promise.all([programs.linked(), passes]);
    signal.throwIfAborted();
    lease.value.life.signal.throwIfAborted();
    stagedStudios.set(scene, { renderer, look, quality, studio: studio! });
    return () => {
      if (stagedStudios.get(scene)?.studio === studio) cancel();
    };
  } catch (error) {
    cancel();
    throw error;
  } finally {
    programs.dispose();
    lease.release();
  }
}

function studioAtmosphere(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  quality: LookQualityTier,
) {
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
  return { atmosphere, sky, group, releaseSkyBake };
}

const syncStudioSun = (
  sun: ReturnType<typeof getWorldSunVisibilityPass>,
  enclosed: boolean | undefined,
  receivers: boolean,
  output: LookPostOutput | undefined,
  sky: THREE.Object3D,
) => {
  if (sun) sun.hookObject.visible = !enclosed && (receivers || Boolean(output && sky.visible));
};

const mountStudio = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  { quality, look, backdrop, resolvedCamera, enclosed }: StudioOptions,
  root = studioRoot(look, quality),
): StudioMount => {
  configureStudioRenderer(renderer);
  // Without shadow maps the SDK attaches one unshadowed sun; the enclosed rig shadows that one.
  const withSingleSun = (run: () => void) => {
    renderer.shadowMap.enabled = !enclosed;
    try {
      run();
    } finally {
      renderer.shadowMap.enabled = true;
    }
  };
  const { atmosphere, sky, group, releaseSkyBake } = studioAtmosphere(renderer, scene, quality);
  let rig: ReturnType<typeof createEnclosedRig> | undefined;
  let output: LookPostOutput | undefined;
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
    rig?.dispose();
    output?.dispose();
    atmosphere.dispose();
    releaseSkyBake();
  };
  try {
    const setCamera: StudioEnvironment['setCamera'] = (view, intent) => {
      resolvedCamera = intent;
      if (intent) applyWorldLens(view, intent);
    };
    setCamera(camera, resolvedCamera);
    withSingleSun(() => atmosphere.attach(root, camera));
    atmosphere.setEnabled(true);
    setBackdrop(backdrop);
    if (enclosed) rig = createEnclosedRig(renderer, scene, group, sky, quality, look);
    const prepared = new WeakSet<THREE.Object3D>();
    const sun = getWorldSunVisibilityPass(scene);
    let receivers = false;
    const exposure = () => resolvedCamera?.exposure.targetEv ?? look.exposureEv ?? 0;
    const postOptions = (autoExposure?: boolean) => ({
      exposureEv: exposure(),
      autoExposure,
      filmGrade: look.grade,
      transparent: !sky.visible && !scene.background,
      cameraCut: true,
      // SSR misses answer with a constant sky, and the G-buffer ignores clip planes.
      passes: { gtao: Boolean(rig) && !renderer.localClippingEnabled, ssr: false, taa: false },
    });
    return {
      enable(active) {
        atmosphere.setEnabled(active);
      },
      prewarm(programs, subject) {
        programs.start(subject, camera, Boolean(output));
        const size = new THREE.Vector2();
        if (output) renderer.getDrawingBufferSize(size);
        return Promise.all([
          sun?.hookObject.visible ? sun.prewarm(renderer, size.x, size.y) : undefined,
          output?.prewarm(camera as THREE.PerspectiveCamera, postOptions()),
        ]);
      },
      prepare(object) {
        if (prepared.has(object)) return;
        const { hasEffects, receivesSun } = prepareStudioMaterials(object, () =>
          atmosphere.prepareRoot(object),
        );
        receivers ||= receivesSun;
        rig?.prepare(object);
        // Unlit effect layers take their look from the film grade, independent of scene lights.
        if (rig || hasEffects) output ??= new LookPostOutput(renderer, scene, quality);
        syncStudioSun(sun, enclosed, receivers, output, sky);
        prepared.add(object);
      },
      setCamera,
      render(view, delta = 0) {
        syncStudioSun(sun, enclosed, receivers, output, sky);
        withSingleSun(() => atmosphere.update(view, delta));
        if (output) {
          const camera = view as THREE.PerspectiveCamera;
          const autoExposure = rig?.prepareFrame(camera, hasFixedExposure(resolvedCamera));
          return output.render(camera, postOptions(autoExposure));
        }
        const prevExposure = renderer.toneMappingExposure;
        renderer.toneMappingExposure = 2 ** exposure();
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
