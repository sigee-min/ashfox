import { type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import { resolveRelUrl } from './assetUrl';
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
import { isAdditiveMaterial } from './glbPrepare';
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
  const additive = isAdditiveMaterial(mat);
  const mesh = particleMesh(
    geometry,
    source.name,
    additive ? 5 : 4,
    additive,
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
        uAxis: {
          value: new THREE.Vector4().fromArray(effect.pixels, tail + 4),
        },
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

const activeRings = new WeakMap<THREE.Scene, Map<Activation, EffectLayer>>();

function registerRing(scene: THREE.Scene | undefined, activation: Activation, effect: EffectLayer) {
  if (scene && effect.wave) {
    let rings = activeRings.get(scene);
    if (!rings) {
      rings = new Map();
      activeRings.set(scene, rings);
    }
    rings.set(activation, effect);
  }
}
export function bindShockWaves(
  scene: THREE.Scene,
  camera: THREE.Camera,
  material: THREE.ShaderMaterial,
  depth: THREE.DepthTexture | null,
  reversed: boolean,
) {
  const rings = activeRings.get(scene);
  let used = 0;
  if (rings?.size && depth) {
    (material.uniforms.uShockDepth ??= { value: null }).value = depth;
    (material.uniforms.uShockReversed ??= { value: false }).value = reversed;
    const rows = (material.uniforms.uShockRows ??= {
      value: new Float32Array(32),
    });
    const m = new THREE.Matrix4();
    rows.value.fill(0);
    for (const [{ group, clock, radiance }, layer] of rings) {
      const [start, end] = layer.pixels;
      if (clock.value < start! || clock.value >= end! || !visibleIn(group, scene)) continue;
      m.multiplyMatrices(camera.matrixWorldInverse, group.parent!.matrixWorld);
      const [radius, strength] = layer.wave!;
      const scale = m.getMaxScaleOnAxis();
      if (!(scale > 0)) continue;
      const p = m.elements;
      rows.value.set(
        [
          p[12],
          p[13],
          p[14],
          radius * scale,
          p[4] / scale,
          p[5] / scale,
          p[6] / scale,
          (Math.min(8, strength * radiance.x) * (end! - clock.value)) / (end! - start!),
        ],
        used,
      );
      used += 8;
      if (used === 32) break;
    }
  }
  const enabled = used > 0;
  if (Boolean(material.defines.ASHFOX_SHOCKS) === enabled) return enabled;
  if (used) material.defines.ASHFOX_SHOCKS = 1;
  else {
    delete material.defines.ASHFOX_SHOCKS;
    material.uniforms.uShockDepth!.value = null;
  }
  material.needsUpdate = true;
  return enabled;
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
    reserve(layers: EffectLayer[], extra = 0) {
      const count = layers.reduce((n, l) => n + (l.count || 1), 0);
      const upload = layers.reduce((n, l) => n + (shared.has(l) ? 0 : l.pixels.length * 4), 0);
      if (
        instances + extra + count > limits.ambientParticlesMax ||
        bytes + upload > effectAtlasBytes(limits)
      )
        throw new Error('Effect capacity exceeded');
      instances += count + extra;
    },
    releaseStroke(count: number) {
      instances -= count;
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
      registerRing(scene, activation, effect);
    },
    release(effect: EffectLayer, activation: Activation) {
      const batch = shared.get(effect)!;
      batch.members.delete(activation);
      if (scene) activeRings.get(scene)?.delete(activation);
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
  extra = 0,
) {
  const layers: EffectSource[] = [];
  root.traverse((obj) => {
    const mesh = obj as EffectSource;
    if (mesh.isMesh && mesh.material.userData?.ashfoxEffect) {
      validateEffectLayer(mesh.material.userData.ashfoxEffect);
      layers.push(mesh);
    }
  });
  capacity.reserve(
    layers.map((l) => l.material.userData.ashfoxEffect),
    extra,
  );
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

type BladePose = { t: number; tip: THREE.Vector3; heel: THREE.Vector3 };
const trailSteps = 16;
const scarPixels = [
  [0, 0],
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, 1],
  [1, -1],
  [-2, 1],
  [2, -1],
] as const;

function impactSurface(point: THREE.Vector3, spawn: AshfoxVfxSpawn) {
  const face = spawn.receiver;
  if (!face) return;
  if (spawn.attach !== 'world') throw new Error('Decals need world placement');
  const normal = (spawn.normal?.clone() ?? new THREE.Vector3(0, 1, 0)).normalize();
  const axis = [0, 1, 2].find((i) => Math.abs(normal.getComponent(i)) === 1);
  if (axis === undefined) return;
  const { object, min, max } = face;
  const u = (axis + 1) % 3,
    v = (axis + 2) % 3;
  const plane = (normal.getComponent(axis) > 0 ? max : min).getComponent(axis);
  if (
    Math.abs(point.getComponent(axis) - plane) > 1e-5 ||
    !new THREE.Box3(min.clone(), max.clone()).expandByScalar(1e-5).containsPoint(point)
  )
    return;
  const center = point.clone().multiplyScalar(16).floor();
  const pixels: THREE.Vector3[][] = [];
  for (const [x, y] of scarPixels) {
    const a = center
      .clone()
      .setComponent(u, center.getComponent(u) + x)
      .setComponent(v, center.getComponent(v) + y)
      .multiplyScalar(1 / 16)
      .setComponent(axis, plane);
    const c = a
      .clone()
      .setComponent(u, a.getComponent(u) + 1 / 16)
      .setComponent(v, a.getComponent(v) + 1 / 16);
    if (
      a.getComponent(u) < min.getComponent(u) ||
      c.getComponent(u) > max.getComponent(u) ||
      a.getComponent(v) < min.getComponent(v) ||
      c.getComponent(v) > max.getComponent(v)
    )
      continue;
    pixels.push([
      a,
      a.clone().setComponent(u, c.getComponent(u)),
      c,
      a.clone().setComponent(v, c.getComponent(v)),
    ]);
  }
  object.updateWorldMatrix(true, false);
  return { object, matrix: object.matrixWorld.clone(), pixels };
}

function bladeHistory(scene: THREE.Scene, blade: NonNullable<AshfoxVfxSpawn['blade']>) {
  const poses: BladePose[] = [];
  let cut = blade.cut;

  function sample(t: number) {
    const { tip, heel } = blade;
    if (!attached(scene, tip) || !attached(scene, heel)) {
      poses.length = 0;
      return;
    }
    const p = {
      t,
      tip: tip.getWorldPosition(new THREE.Vector3()),
      heel: heel.getWorldPosition(new THREE.Vector3()),
    };
    const prev = poses.at(-1);
    if (
      prev &&
      (t < prev.t ||
        t - prev.t > 0.1 ||
        cut !== blade.cut ||
        prev.tip.distanceToSquared(p.tip) > 4 ||
        prev.heel.distanceToSquared(p.heel) > 4)
    )
      poses.length = 0;
    cut = blade.cut;
    if (poses.at(-1)?.t === t) poses.pop();
    poses.push(p);
    while (poses.length > trailSteps + 1 || (poses.length > 1 && poses[1]!.t <= t - 0.1))
      poses.shift();
  }
  return { poses, sample };
}

function bladeSweep(
  scene: THREE.Scene,
  blade: NonNullable<AshfoxVfxSpawn['blade']>,
  intensity: number,
) {
  const { poses, sample } = bladeHistory(scene, blade);
  const color = blade.color.clone().multiplyScalar(intensity);
  const tipStart = new THREE.Vector3(),
    heelStart = new THREE.Vector3(),
    heelMotion = new THREE.Vector3(),
    turn = new THREE.Vector3();
  function draw(t: number, fade: number, quad: ReturnType<typeof impactBatch>['quad']) {
    sample(t);
    const latest = poses.at(-1);
    if (!latest) return;
    const alpha = (s: number) => fade * 0.58 * Math.max(0, 1 - (t - s) * 10);
    // Subtract translation before testing for a pivot inside the blade.
    // A rotating sweep shares one heel across the entire fan, even in depth.
    const fan = poses.some((pose, i) => {
      if (!i) return false;
      const prev = poses[i - 1]!;
      heelMotion.subVectors(pose.heel, prev.heel);
      turn.subVectors(pose.tip, prev.tip).sub(heelMotion);
      const along = turn.dot(heelMotion);
      return along < 0 && along + turn.lengthSq() > 0;
    });
    for (let i = 1; i < poses.length; i++) {
      const a = poses[i - 1]!,
        b = poses[i]!;
      const k = (t - 0.1 - a.t) / (b.t - a.t);
      quad(
        k > 0 ? tipStart.lerpVectors(a.tip, b.tip, k) : a.tip,
        fan ? latest.heel : k > 0 ? heelStart.lerpVectors(a.heel, b.heel, k) : a.heel,
        fan ? latest.heel : b.heel,
        b.tip,
        color,
        alpha(a.t),
        alpha(b.t),
        fan ? alpha(latest.t) : undefined,
      );
    }
  }
  return { sample, draw };
}

function impactStroke(scene: THREE.Scene, point: THREE.Vector3, spawn: AshfoxVfxSpawn) {
  if (!spawn.blade && !spawn.receiver) return;
  const face = impactSurface(scene.localToWorld(point.clone()), spawn);
  const blade = spawn.blade;
  if (!face && !blade) return;
  const sweep = blade && bladeSweep(scene, blade, spawn.intensity ?? 1);
  return {
    hasReceiver: !!face,
    cost: (blade ? trailSteps : 0) + (face?.pixels.length ?? 0),
    draw(
      t: number,
      duration: number,
      markStart: number,
      quad: ReturnType<typeof impactBatch>['quad'],
    ) {
      if (t < duration) sweep?.draw(t, Math.min(1, 3 * (1 - t / duration)), quad);
      if (!face) return;
      face.object.updateWorldMatrix(true, false);
      if (!attached(scene, face.object) || !face.matrix.equals(face.object.matrixWorld))
        face.pixels.length = 0;
      if (t < markStart) return;
      const fade = Math.min(1, 3 * (1 - (t - markStart) / duration));
      for (const [i, p] of face.pixels.entries()) {
        const alpha = fade * (i < 5 ? 0.88 : 0.62);
        quad(p[0]!, p[1]!, p[2]!, p[3]!, scarTint, alpha, alpha);
      }
    },
    sample: sweep?.sample,
  };
}

const scarTint = new THREE.Color(0x231710);
function impactBatch(scene: THREE.Scene) {
  const geometry = new THREE.BufferGeometry();
  const count = LOOK_QUALITY_TIERS.mobile.ambientParticlesMax;
  const position = new THREE.BufferAttribute(new Float32Array(count * 12), 3).setUsage(
    THREE.DynamicDrawUsage,
  );
  const color = new THREE.BufferAttribute(new Float32Array(count * 16), 4).setUsage(
    THREE.DynamicDrawUsage,
  );
  const indices = new Uint16Array(count * 6);
  for (let i = 0; i < count; i++) {
    const a = i * 4;
    indices.set([a, a + 1, a + 2, a, a + 2, a + 3], i * 6);
  }
  geometry
    .setAttribute('position', position)
    .setAttribute('color', color)
    .setIndex(new THREE.BufferAttribute(indices, 1));
  const material = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  material.forceSinglePass = true;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Ashfox impact surfaces';
  mesh.raycast = () => {};
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  let n = 0;
  function vertex(v: THREE.Vector3, c: THREE.Color, a: number) {
    position.setXYZ(n, v.x, v.y, v.z);
    color.setXYZW(n++, c.r, c.g, c.b, a);
  }
  return {
    quad(
      a: THREE.Vector3,
      b: THREE.Vector3,
      c: THREE.Vector3,
      d: THREE.Vector3,
      tint: THREE.Color,
      start: number,
      end: number,
      pivot?: number,
    ) {
      vertex(a, tint, start);
      vertex(b, tint, pivot ?? start);
      vertex(c, tint, pivot ?? end);
      vertex(d, tint, end);
    },
    publish() {
      geometry.setDrawRange(0, n * 1.5);
      if (n) {
        scene.updateWorldMatrix(true, false);
        mesh.matrix.copy(scene.matrixWorld).invert();
        mesh.matrixWorldNeedsUpdate = true;
        if (!mesh.parent) scene.add(mesh);
        for (const attr of [position, color]) {
          attr.clearUpdateRanges();
          attr.addUpdateRange(0, n * attr.itemSize);
          attr.needsUpdate = true;
        }
      } else mesh.removeFromParent();
      n = 0;
    },
    dispose() {
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
    },
  };
}

interface VfxInstance {
  stroke: ReturnType<typeof impactStroke>;
  effect: ReturnType<typeof bindEffect>;
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  action: THREE.AnimationAction | null;
  elapsed: number;
  duration: number;
  markStart: number;
  loop: boolean;
  detachable: boolean;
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

function placement(
  scene: THREE.Scene,
  anchor: THREE.Object3D,
  spawn: AshfoxVfxSpawn,
  offset?: THREE.Vector3,
) {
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
  if (offset) position.copy(offset);
  if (world) scene.worldToLocal(anchor.localToWorld(position));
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

async function createVfxInstance(
  templates: AshfoxTemplateCache,
  capacity: ReturnType<typeof effectCapacity>,
  missingDepth: () => void,
  gen: number,
  id: string,
  asset: AshfoxManifestAsset,
  baseUrl: string | undefined,
  stroke: VfxInstance['stroke'],
): Promise<VfxInstance> {
  const { template, root } = await templates.instantiate(resolveRelUrl(asset.model!, baseUrl));
  let effect: ReturnType<typeof bindEffect>;
  try {
    effect = bindEffect(root, missingDepth, capacity, stroke?.cost);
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
    stroke,
    elapsed: 0,
    duration: asset.durationSeconds!,
    markStart: stroke?.hasReceiver ? asset.markStartSeconds! : 0,
    loop,
    detachable: false,
    activation: 0,
    owner: null,
    anchor: null,
    id,
    generation: gen,
    template,
  };
}

function advanceEffect(inst: VfxInstance, dt: number, scene: THREE.Scene) {
  inst.elapsed += dt;
  if (
    (inst.anchor && !attached(scene, inst.anchor)) ||
    (!inst.loop && inst.elapsed >= inst.duration + inst.markStart)
  )
    return false;
  if (inst.loop) inst.elapsed %= inst.duration;
  if (inst.action) inst.mixer.setTime(inst.elapsed);
  inst.effect.pose(inst.elapsed);
  return true;
}

function retireOwnedVfx(activeVfx: VfxInstance[], owner: object, retire: (index: number) => void) {
  let detached = false;
  for (let i = activeVfx.length - 1; i >= 0; i -= 1) {
    const inst = activeVfx[i]!;
    if (inst.owner !== owner) continue;
    if (!inst.detachable) retire(i);
    else {
      inst.owner = null;
      detached = true;
    }
  }
  return detached;
}

function retireEffect(
  activeVfx: VfxInstance[],
  index: number,
  generation: number,
  releaseVfxInst: (inst: VfxInstance) => void,
  vfxPool: Map<string, VfxInstance[]>,
) {
  const inst = activeVfx[index]!;
  inst.activation = 0;
  inst.root.visible = false;
  inst.root.removeFromParent();
  inst.owner = null;
  inst.anchor = null;
  const last = activeVfx.pop()!;
  if (last !== inst) activeVfx[index] = last;
  if (inst.stroke || inst.generation !== generation || inst.effect.hasParticles) {
    releaseVfxInst(inst);
    return;
  }
  inst.action?.stop();
  const bucket = vfxPool.get(inst.id) ?? [];
  bucket.push(inst);
  vfxPool.set(inst.id, bucket);
}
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
  let surfaces: ReturnType<typeof impactBatch> | undefined;
  const releaseVfxInst = (inst: VfxInstance): void => {
    capacity.releaseStroke(inst.stroke?.cost ?? 0);
    inst.effect.dispose();
    inst.mixer.stopAllAction();
    templates.release(inst.template);
  };
  const retire = (index: number): void => {
    retireEffect(activeVfx, index, generation, releaseVfxInst, vfxPool);
  };
  const spawnVfx = async (
    id: string,
    anchor: THREE.Object3D,
    owner: object | null = null,
    spawn: AshfoxVfxSpawn = { attach: 'local' },
    ready?: () => Promise<boolean>,
    at?: { position: THREE.Vector3; pack?: AshfoxManifest },
  ): Promise<AshfoxVfxHandle | null> => {
    const requested = generation;
    try {
      const pose = placement(opts.scene, anchor, spawn, at?.position);
      const stroke = impactStroke(opts.scene, pose.position, spawn);
      const tracked = spawn.attach === 'local' && attached(opts.scene, anchor) ? anchor : null;
      const current = () =>
        requested === generation && live(owner) && (!tracked || attached(opts.scene, tracked));
      const manifest = at?.pack ?? (await getManifest());
      if (!current()) return null;
      const asset = resolveVfx(opts, manifest, id);
      if (!asset) return null;
      if (stroke && asset.loop === 'loop')
        throw new Error('Impact surfaces require a one-shot effect');
      const key = at?.pack ? JSON.stringify([manifest.baseUrl, id]) : id;
      const inst =
        (stroke ? undefined : vfxPool.get(key)?.pop()) ??
        (await createVfxInstance(
          templates,
          capacity,
          missingDepth,
          generation,
          key,
          asset,
          manifest.baseUrl ?? opts.manifestUrl,
          stroke,
        ));
      if ((ready && !(await ready())) || !current()) {
        releaseVfxInst(inst);
        return null;
      }
      const activation = ++nextActivation;
      inst.activation = activation;
      inst.elapsed = 0;
      inst.owner = owner;
      inst.detachable = spawn.attach === 'world' && !inst.loop;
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
      stroke?.sample?.(0);
      activeVfx.push(inst);
      opts.onVfxSpawn?.({
        id,
        anchor: anchor.name,
        object: inst.root,
        loop: inst.loop,
      });
      return {
        id,
        object: inst.root,
        loop: inst.loop,
        stop: () => {
          if (inst.activation === activation) retire(activeVfx.indexOf(inst));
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
        if (!advanceEffect(inst, dt, opts.scene)) {
          retire(i);
          continue;
        }
        if (inst.stroke) {
          surfaces ??= impactBatch(opts.scene);
          inst.stroke.draw(inst.elapsed, inst.duration, inst.markStart, surfaces.quad);
        }
      }
      surfaces?.publish();
    },
    retire: (owner: object) => retireOwnedVfx(activeVfx, owner, retire),
    invalidate,
    dispose: (): void => {
      invalidate();
      while (activeVfx.length) retire(activeVfx.length - 1);
      surfaces?.dispose();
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
  retireOwner: (owner: object) => boolean;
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
    retireOwner: (owner: object) => {
      if (!sound.live(owner)) return false;
      const ringing = sound.retire(owner);
      return vfx.retire(owner) || ringing;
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
