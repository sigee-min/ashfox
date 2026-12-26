import { type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import { resolveRelUrl } from './helpers';
import { createSoundService } from './soundPool';
import type {
  AshfoxManifest,
  AshfoxManifestAsset,
  AshfoxRuntimeDiagnostic,
  AshfoxRuntimeOptions,
  AshfoxRuntimeStats,
  AshfoxVfxHandle,
  AshfoxVfxSpawn,
} from './types';

import * as THREE from 'three';
import { particleMesh } from './worldParticlePass';
import { threeAdapter } from './adapter';
import { LOOK_QUALITY_TIERS } from '../../spec/look';
import { effectAtlasBytes, validateEffectLayer, type EffectLayer } from '../../spec/vfx';

function flashDepthReporter(opts: AshfoxRuntimeOptions) {
  let reportedDepth = false;
  return () => {
    if (reportedDepth) return;
    reportedDepth = true;
    const diagnostic = {
      code: 'vfx.depth_missing',
      message: 'Effect rendered without soft intersections because this view has no opaque depth.',
    } as const;
    if (opts.onDiagnostic) opts.onDiagnostic(diagnostic);
    else THREE.warn(diagnostic.message);
  };
}

function effectGeometry(source: THREE.BufferGeometry, effect: EffectLayer) {
  const unit = effect.pixels[3]!;
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(source.index);
  for (const attribute of ['position', 'normal', 'uv'])
    geometry.setAttribute(attribute, source.getAttribute(attribute));
  geometry.instanceCount = effect.count || 1;
  if (effect.count) {
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3().fromArray(effect.min!).multiplyScalar(unit),
      new THREE.Vector3().fromArray(effect.max!).multiplyScalar(unit),
    );
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
  }
  return geometry;
}

type EffectSource = THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
interface Activation {
  group: THREE.Group;
  clock: { value: number };
  radiance: THREE.Vector2;
}

function visibleIn(group: THREE.Object3D, root: THREE.Object3D) {
  for (let node: THREE.Object3D | null = group; node; node = node.parent) {
    if (!node.visible) return false;
    if (node === root) return true;
  }
  return false;
}

function effectBatch(
  source: EffectSource,
  parent: THREE.Object3D,
  programs: Map<THREE.Side, THREE.ShaderMaterial>,
  onMissingDepth?: () => void,
) {
  const mat = source.material;
  const effect: EffectLayer = mat.userData.ashfoxEffect;
  const burst = effect.count > 0;
  const geometry = effectGeometry(source.geometry, effect);
  const controls = new THREE.Vector3().fromArray(effect.pixels, 4);
  const tail = controls.x ? 4 * (2 + effect.pixels[2]! + effect.pixels[7]!) : 0;
  const keys = new THREE.DataTexture(
    new Float32Array(effect.pixels),
    effect.width,
    effect.pixels.length / (4 * effect.width),
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  keys.needsUpdate = true;
  const shaders = threeAdapter().shaders;
  const side = controls.z < 0 ? THREE.FrontSide : THREE.DoubleSide;
  const mesh = particleMesh(
    geometry,
    source.name,
    mat.blending === THREE.AdditiveBlending ? 5 : 4,
    mat.blending === THREE.AdditiveBlending,
    {
      vertexShader: shaders.effectVert,
      fragmentShader: shaders.effectFrag,
      side,
      uniforms: {
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
        uCount: { value: effect.count || 1 },
        uKeys: { value: keys },
        uMap: { value: mat.map },
        uTint: { value: mat.color },
        uBurst: { value: burst },
        uControls: { value: controls },
        uGlow: { value: new THREE.Vector4().fromArray(effect.pixels, tail) },
        uAxis: { value: new THREE.Vector4().fromArray(effect.pixels, tail + 4) },
      },
    },
    programs.get(side),
  );
  if (controls.y && onMissingDepth)
    mesh.onBeforeRender = () => {
      if (!mesh.material.uniforms.uHasSceneDepth!.value) onMissingDepth();
    };
  mesh.material.userData = mat.userData;
  mesh.visible = true;
  mesh.frustumCulled = true;

  programs.delete(side);
  const members = new Set<Activation>();
  const stride = effect.count || 1;
  const inverse = new THREE.Matrix4(),
    local = new THREE.Matrix4();
  const bounds = new THREE.Sphere();
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const original = geometry.boundingSphere!.clone();
  const update = mesh.updateMatrixWorld.bind(mesh);
  // The fourth row of each affine matrix carries the clock, intensity and hue.
  // The attribute divisor repeats that row for the whole authored particle track.
  let poses: THREE.InstancedBufferAttribute;
  mesh.updateMatrixWorld = (force) => {
    update(force);
    if (!poses || poses.count < members.size) {
      if (poses) geometry.dispose();
      poses = new THREE.InstancedBufferAttribute(
        new Float32Array(16 * THREE.MathUtils.ceilPowerOfTwo(members.size)),
        16,
        false,
        stride,
      );
      poses.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('aEffect', poses);
    }
    inverse.copy(mesh.matrixWorld).invert();
    geometry.boundingSphere!.makeEmpty();
    let offset = 0;
    for (const { group, clock, radiance } of members) {
      if (!visibleIn(group, parent)) continue;
      group.updateWorldMatrix(true, false);
      local.multiplyMatrices(inverse, group.matrixWorld);
      geometry.boundingSphere!.union(bounds.copy(original).applyMatrix4(local));
      local.toArray(poses.array, offset);
      poses.array[offset + 3] = clock.value;
      poses.array[offset + 7] = radiance.x;
      poses.array[offset + 11] = radiance.y;
      offset += 16;
    }
    geometry.instanceCount = (stride * offset) / 16;
    mesh.visible = offset > 0;
    if (offset) {
      poses.clearUpdateRanges();
      poses.addUpdateRange(0, offset);
      poses.needsUpdate = true;
    }
  };
  const container = new THREE.Group();
  container.add(mesh);
  parent.add(container);
  return { members, mesh, keys, container };
}

function effectCapacity(scene?: THREE.Scene) {
  const programs = new Map<THREE.Side, THREE.ShaderMaterial>();
  const limits = LOOK_QUALITY_TIERS.mobile;
  const shared = new Map<EffectLayer, ReturnType<typeof effectBatch>>();
  let instances = 0,
    bytes = 0;
  return {
    dispose() {
      for (const material of programs.values()) material.dispose();
      programs.clear();
    },
    reserve(layers: EffectLayer[]) {
      const count = layers.reduce((n, l) => n + (l.count || 1), 0);
      const upload = layers.reduce((n, l) => n + (shared.has(l) ? 0 : l.pixels.length * 4), 0);
      if (
        instances + count > limits.ambientParticlesMax ||
        bytes + upload > effectAtlasBytes(limits)
      )
        throw new Error('Effect capacity exceeded');
      instances += count;
    },

    acquire(source: EffectSource, activation: Activation, onMissingDepth?: () => void) {
      const effect: EffectLayer = source.material.userData.ashfoxEffect;
      let batch = shared.get(effect);
      if (!batch) {
        batch = effectBatch(source, scene ?? activation.group, programs, onMissingDepth);
        bytes += effect.pixels.length * 4;
        shared.set(effect, batch);
      }
      batch.members.add(activation);
    },
    release(effect: EffectLayer, activation: Activation) {
      const batch = shared.get(effect)!;
      batch.members.delete(activation);
      instances -= effect.count || 1;
      if (batch.members.size) return;
      shared.delete(effect);
      bytes -= effect.pixels.length * 4;
      batch.keys.dispose();
      batch.container.removeFromParent();
      batch.mesh.geometry.dispose();
      const material = batch.mesh.material;
      if (scene && !programs.has(material.side)) {
        material.userData = {};
        for (const key of Object.keys(material.uniforms)) delete material.uniforms[key];
        programs.set(material.side, material);
      } else material.dispose();
    },
  };
}
export function bindEffect(
  root: THREE.Object3D,
  onMissingDepth?: () => void,
  capacity = effectCapacity(),
) {
  const layers: EffectSource[] = [];
  root.traverse((obj) => {
    const mesh = obj as EffectSource;
    if (mesh.isMesh && mesh.material.userData?.ashfoxEffect) {
      validateEffectLayer(mesh.material.userData.ashfoxEffect);
      layers.push(mesh);
    }
  });
  capacity.reserve(layers.map((l) => l.material.userData.ashfoxEffect));
  const radiance = new THREE.Vector2(1, 0);
  const clock = { value: 0 };
  const bindings = layers.map((source) => {
    const effect: EffectLayer = source.material.userData.ashfoxEffect;
    const group = new THREE.Group();
    const parent = source.parent!;
    if (!effect.count) {
      group.position.copy(source.position);
      group.quaternion.copy(source.quaternion);
      group.scale.copy(source.scale);
    }
    const activation = { group, clock, radiance };
    capacity.acquire(source, activation, onMissingDepth);
    parent.add(group);
    source.removeFromParent();
    return { activation, source, parent, effect };
  });
  return {
    hasParticles: layers.length > 0,
    clips(animations: THREE.AnimationClip[]) {
      // Pure GPU bursts have no transform channels in glTF.
      if (animations.length || !layers.length) return animations;
      const effect: EffectLayer = layers[0]!.material.userData.ashfoxEffect;
      const clip = new THREE.AnimationClip(root.name, effect.pixels[1]!, []);
      clip.userData.ashfoxActions = [root.name];
      clip.userData.ashfoxLoop = effect.pixels[0] ? 'loop' : 'once';
      return [clip];
    },
    pose(time: number) {
      clock.value = time;
    },
    radiance,
    dispose() {
      for (const b of bindings) {
        b.activation.group.removeFromParent();
        b.parent.add(b.source);
        capacity.release(b.effect, b.activation);
      }
    },
  };
}

interface VfxInstance {
  effect: ReturnType<typeof bindEffect>;
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  action: THREE.AnimationAction | null;
  elapsed: number;
  duration: number;
  loop: boolean;
  stopped: boolean;
  activation: number;
  owner: object | null;
  anchor: THREE.Object3D | null;
  id: string;
  generation: number;
  template: AshfoxTemplate;
}

function reportDiagnostic(opts: AshfoxRuntimeOptions, diagnostic: AshfoxRuntimeDiagnostic): void {
  if (opts.onDiagnostic) opts.onDiagnostic(diagnostic);
  else {
    queueMicrotask(() => {
      throw new Error(`[ashfox] ${diagnostic.code}: ${diagnostic.message}`);
    });
  }
}

function placement(scene: THREE.Scene, anchor: THREE.Object3D, spawn: AshfoxVfxSpawn) {
  const {
    attach,
    normal = new THREE.Vector3(0, 1, 0),
    rotation = 0,
    seed = 0,
    scale = 1,
    intensity = 1,
    hue = 0,
  } = spawn;
  if (
    ![normal.lengthSq(), rotation, scale, intensity, hue].every(Number.isFinite) ||
    normal.lengthSq() === 0 ||
    scale <= 0 ||
    intensity < 0 ||
    seed !== seed >>> 0 ||
    !['local', 'world'].includes(attach)
  )
    throw new Error('Invalid effect spawn');
  const position = new THREE.Vector3();
  const world = attach === 'world';
  if (world) scene.worldToLocal(anchor.getWorldPosition(position));
  const orientation = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 1, 0),
    normal.clone().normalize(),
  );
  const angle = rotation + (Math.imul(seed, 0x9e3779b9) >>> 0) * ((2 * Math.PI) / 4294967296);
  orientation.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angle));
  if (world) orientation.premultiply(scene.getWorldQuaternion(new THREE.Quaternion()).invert());
  return {
    position,
    orientation,
    scale,
    intensity,
    hue: (hue - Math.floor(hue)) * 3,
    parent: world ? scene : anchor,
  };
}

function attached(scene: THREE.Scene, anchor: THREE.Object3D) {
  for (let node: THREE.Object3D | null = anchor; node; node = node.parent)
    if (node === scene) return true;
  return false;
}

const resolveVfx = (
  opts: AshfoxRuntimeOptions,
  manifest: AshfoxManifest,
  id: string,
): AshfoxManifestAsset | undefined => {
  const asset = manifest.assets.find((a) => a.id === id || a.id === `vfx.${id}`);
  if (!asset || asset.kind !== 'vfx' || !asset.model) {
    reportDiagnostic(opts, {
      code: 'vfx.unresolved',
      assetId: id,
      message: `VFX "${id}" has no kind:"vfx" manifest entry with a model`,
    });
    return undefined;
  }
  if (
    (asset.loop !== 'once' && asset.loop !== 'loop') ||
    !(typeof asset.durationSeconds === 'number' && asset.durationSeconds > 0)
  ) {
    reportDiagnostic(opts, {
      code: 'vfx.timing',
      assetId: asset.id,
      message: `VFX "${asset.id}" manifest entry lacks loop or durationSeconds`,
    });
    return undefined;
  }
  return asset;
};

function createVfxService(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  templates: AshfoxTemplateCache,
  live: (owner: object | null) => boolean,
) {
  const vfxPool = new Map<string, VfxInstance[]>();
  const activeVfx: VfxInstance[] = [];
  let generation = 0;
  let nextActivation = 0;
  const missingDepth = flashDepthReporter(opts);
  const capacity = effectCapacity(opts.scene);
  const releaseVfxInst = (inst: VfxInstance): void => {
    inst.effect.dispose();
    inst.mixer.stopAllAction();
    templates.release(inst.template);
  };
  const createInstance = async (
    id: string,
    asset: AshfoxManifestAsset,
    baseUrl: string | undefined,
  ): Promise<VfxInstance> => {
    const gen = generation;
    const { template, root } = await templates.instantiate(resolveRelUrl(asset.model!, baseUrl));
    let effect: ReturnType<typeof bindEffect>;
    try {
      effect = bindEffect(root, missingDepth, capacity);
    } catch (error) {
      templates.release(template);
      throw error;
    }
    const mixer = new THREE.AnimationMixer(root);
    const clip = template.animations[0];
    const loop = asset.loop === 'loop';
    const action = clip ? mixer.clipAction(clip) : null;
    if (action) {
      action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
      action.clampWhenFinished = !loop;
    }
    return {
      root,
      mixer,
      effect,
      action,
      elapsed: 0,
      duration: asset.durationSeconds!,
      loop,
      stopped: false,
      activation: 0,
      owner: null,
      anchor: null,
      id,
      generation: gen,
      template,
    };
  };
  const retire = (index: number): void => {
    const inst = activeVfx[index]!;
    inst.activation = 0;
    inst.root.visible = false;
    inst.root.removeFromParent();
    inst.owner = null;
    inst.anchor = null;
    const last = activeVfx.pop()!;
    if (last !== inst) activeVfx[index] = last;
    if (inst.generation !== generation || inst.effect.hasParticles) {
      releaseVfxInst(inst);
      return;
    }
    inst.action?.stop();
    const bucket = vfxPool.get(inst.id) ?? [];
    bucket.push(inst);
    vfxPool.set(inst.id, bucket);
  };
  const spawnVfx = async (
    id: string,
    anchor: THREE.Object3D,
    owner: object | null = null,
    spawn: AshfoxVfxSpawn = { attach: 'local' },
  ): Promise<AshfoxVfxHandle | null> => {
    const requested = generation;
    try {
      const pose = placement(opts.scene, anchor, spawn);
      const tracked = spawn.attach === 'local' && attached(opts.scene, anchor) ? anchor : null;
      const current = () =>
        requested === generation && live(owner) && (!tracked || attached(opts.scene, tracked));
      const manifest = await getManifest();
      if (!current()) return null;
      const asset = resolveVfx(opts, manifest, id);
      if (!asset) return null;
      const inst =
        vfxPool.get(id)?.pop() ??
        (await createInstance(id, asset, manifest.baseUrl ?? opts.manifestUrl));
      if (!current()) {
        releaseVfxInst(inst);
        return null;
      }
      const activation = ++nextActivation;
      inst.activation = activation;
      inst.elapsed = 0;
      inst.stopped = false;
      inst.owner = pose.parent === opts.scene ? null : owner;
      inst.anchor = tracked;
      inst.root.position.copy(pose.position);
      inst.root.quaternion.copy(pose.orientation);
      inst.root.scale.setScalar(pose.scale);
      inst.effect.radiance.set(pose.intensity, pose.hue);
      inst.action?.reset().play();
      inst.mixer.update(0);
      inst.root.visible = true;
      pose.parent.add(inst.root);
      inst.effect.pose(0);
      activeVfx.push(inst);
      opts.onVfxSpawn?.({ id, anchor: anchor.name, object: inst.root, loop: inst.loop });
      return {
        id,
        object: inst.root,
        loop: inst.loop,
        stop: () => {
          if (inst.activation === activation) inst.stopped = true;
        },
      };
    } catch (err) {
      if (requested === generation && live(owner)) {
        reportDiagnostic(opts, {
          code: 'vfx.load_failed',
          assetId: id,
          message: `VFX "${id}" failed to load: ${String(err)}`,
        });
      }
      return null;
    }
  };
  const invalidate = (): void => {
    generation += 1;
    for (const bucket of vfxPool.values()) for (const inst of bucket) releaseVfxInst(inst);
    vfxPool.clear();
  };
  return {
    spawnVfx,
    updateVfx: (dt: number): void => {
      for (let i = activeVfx.length - 1; i >= 0; i -= 1) {
        const inst = activeVfx[i]!;
        inst.elapsed += dt;
        if (
          inst.stopped ||
          (inst.anchor && !attached(opts.scene, inst.anchor)) ||
          (!inst.loop && inst.elapsed >= inst.duration)
        ) {
          retire(i);
          continue;
        }
        inst.mixer.update(dt);
        inst.effect.pose(inst.elapsed % inst.duration);
      }
    },
    retire: (owner: object): void => {
      for (let i = activeVfx.length - 1; i >= 0; i -= 1) {
        if (activeVfx[i]!.owner === owner) retire(i);
      }
    },
    invalidate,
    dispose: (): void => {
      invalidate();
      while (activeVfx.length) retire(activeVfx.length - 1);
      capacity.dispose();
    },
    stats: () => {
      let pooled = 0;
      for (const bucket of vfxPool.values()) pooled += bucket.length;
      return { active: activeVfx.length, pooled };
    },
  };
}

type SoundService = ReturnType<typeof createSoundService>;
type VfxService = ReturnType<typeof createVfxService>;
export type AshfoxServices = {
  templates: AshfoxTemplateCache;
  spawnVfx: VfxService['spawnVfx'];
  updateVfx: VfxService['updateVfx'];
  retireOwner: (owner: object) => void;
  ambience: SoundService['ambience'];
  playSound: SoundService['play'];
  invalidateSounds: SoundService['invalidate'];
  invalidateVfx: VfxService['invalidate'];
  dispose: () => void;
  stats: () => AshfoxRuntimeStats;
};
export function createServices(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
): AshfoxServices {
  const sound = createSoundService(opts, getManifest, fetchFn);
  const vfx = createVfxService(opts, getManifest, templates, sound.live);
  return {
    templates,
    spawnVfx: vfx.spawnVfx,
    updateVfx: vfx.updateVfx,
    retireOwner: (owner: object): void => {
      if (!sound.live(owner)) return;
      sound.retire(owner);
      vfx.retire(owner);
    },
    ambience: sound.ambience,
    playSound: sound.play,
    invalidateSounds: sound.invalidate,
    invalidateVfx: vfx.invalidate,
    dispose: (): void => {
      sound.dispose();
      vfx.dispose();
      templates.dispose();
    },
    stats: (): AshfoxRuntimeStats => ({
      templates: templates.size(),
      sounds: sound.stats(),
      vfx: vfx.stats(),
    }),
  };
}
