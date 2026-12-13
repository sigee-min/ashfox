import * as THREE from 'three';
import { CrowdBounds } from './crowdBounds';
import { bindPointCasterBox, markPointCasterDynamic, markPointCasterMotion } from './shadowCasters';
import { threeAdapter, type ThreeProgramHook } from './adapter';
import { INSTANCE_SCRATCH, isSecondaryLod, type AshfoxTemplate } from './assets';
import { splitAerialMaterialState } from './helpers';
import { ensureInstancedWetExposureAttr } from './worldWetExposure';
import type { AshfoxCrowdHandle, AshfoxCrowdMeta, AshfoxCrowdOptions } from './types';

const CROWD_SKIN_KEY = 'ashfox-crowd-bat-v5';
const CROWD_RIGID_KEY = 'ashfox-crowd-rigid-v1';
// Per-channel tint floor: instances shift subtly below the authored albedo and never brighten it.
const CROWD_TINT_MIN = 0.72;

type CompileHook = NonNullable<ThreeProgramHook['compile']>;
type CacheKeyHook = NonNullable<ThreeProgramHook['cacheKey']>;

interface CrowdSkinBinding {
  readonly batTex: THREE.DataTexture;
  readonly timeRef: { value: number };
  readonly normScale: THREE.Vector3;
}

function injectCrowdSkin(
  shader: THREE.WebGLProgramParametersWithUniforms,
  binding: CrowdSkinBinding,
): void {
  shader.uniforms.uBatTex = { value: binding.batTex };
  shader.uniforms.uBatTime = binding.timeRef;
  shader.uniforms.uBatNormalScale = { value: binding.normScale };
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${threeAdapter().shaders.crowdSkin}`)
    .replace(
      '#include <beginnormal_vertex>',
      '#include <beginnormal_vertex>\nobjectNormal = ashfoxSkinNormal(objectNormal);\n#ifdef USE_TANGENT\nobjectTangent = ashfoxSkinTangent(objectTangent);\n#endif',
    )
    .replace('#include <begin_vertex>', 'vec3 transformed = ashfoxSkinPos(position);');
}

function authoredHook<T>(hook: T | undefined, prototypeHook: T | undefined): T | undefined {
  return hook && hook !== prototypeHook ? hook : undefined;
}

// World atmosphere state must not survive a crowd clone: prepareRoot() rebinds fresh aerial
// callbacks on top of the crowd hooks once it reaches the instanced meshes.
function cloneWithoutAerialState(srcMat: THREE.Material): THREE.Material {
  const original = srcMat.userData;
  const { baseData } = splitAerialMaterialState(original);
  // Three's clone serializes userData, so detach the atmosphere state (it can hold a CSM) first.
  srcMat.userData = baseData;
  try {
    const mat = srcMat.clone();
    mat.userData = { ...baseData, ashfoxCrowdBat: true };
    return mat;
  } finally {
    srcMat.userData = original;
  }
}

function patchCrowdMaterial(
  srcMat: THREE.Material,
  binding: CrowdSkinBinding,
  hasSkin: boolean,
): THREE.Material {
  const hooks = threeAdapter().materialHooks;
  const proto = hooks.readDefaults();
  const authored = hooks.read(srcMat);
  const { state: aerial } = splitAerialMaterialState(srcMat.userData);
  // Chain the authored hooks, never a world aerial binding (prepareRoot reapplies that on top).
  const baseCompile = authoredHook<CompileHook>(
    aerial.__ashfoxAerialBound ? aerial.__ashfoxBaseCompile : authored.compile,
    proto.compile,
  );
  const baseKey = authoredHook<CacheKeyHook>(
    aerial.__ashfoxAerialBound ? aerial.__ashfoxBaseKey : authored.cacheKey,
    proto.cacheKey,
  );
  const mat = cloneWithoutAerialState(srcMat);
  const crowdKey = hasSkin ? CROWD_SKIN_KEY : CROWD_RIGID_KEY;
  // Three's default key is the compile hook's source text; capture it before wrapping so
  // distinct authored hooks never share one compiled program.
  const implicitKey = !baseKey && baseCompile ? `${baseCompile.toString()}|${crowdKey}` : crowdKey;
  const cacheKey = baseKey ? () => `${baseKey.call(mat)}|${crowdKey}` : () => implicitKey;
  if (!hasSkin) {
    hooks.install(mat, baseCompile ? { cacheKey, compile: baseCompile } : { cacheKey });
    return mat;
  }
  hooks.install(mat, {
    cacheKey,
    compile: (shader, renderer) => {
      if (baseCompile) baseCompile.call(mat, shader, renderer);
      injectCrowdSkin(shader, binding);
    },
  });
  return mat;
}

// BAT-skinned shadow casters: the default depth/distance programs only know three's bone
// skinning, so without these the shadows would freeze in the bind pose.
function createCrowdShadowMaterials(
  surface: THREE.Material,
  binding: CrowdSkinBinding,
): readonly [THREE.MeshDepthMaterial, THREE.MeshDistanceMaterial] {
  const textured = surface as Partial<Pick<THREE.MeshStandardMaterial, 'map' | 'alphaMap'>>;
  const depth = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
  });
  const distance = new THREE.MeshDistanceMaterial();
  for (const mat of [depth, distance]) {
    mat.map = textured.map ?? null;
    mat.alphaMap = textured.alphaMap ?? null;
    mat.alphaTest = surface.alphaTest;
    mat.side = surface.side;
    mat.userData = { ashfoxCrowdBat: true };
    threeAdapter().materialHooks.install(mat, {
      cacheKey: () => `${CROWD_SKIN_KEY}|shadow`,
      compile: (shader) => injectCrowdSkin(shader, binding),
    });
  }
  return [depth, distance];
}

// Cut-out face decals keep their authored colour so expressions and skin never tint.
const isCutout = (surface: THREE.Material): boolean => surface.alphaTest > 0;

// Three r185 shares one custom shadow material across every group of a mesh and only
// re-uploads its uniforms on a material change, so groups whose cut-out inputs differ
// (and tint eligibility, which is per object) need their own instanced mesh.
function shadowInputKey(surface: THREE.Material): string {
  if (!isCutout(surface)) return 'opaque';
  const t = surface as Partial<Pick<THREE.MeshStandardMaterial, 'map' | 'alphaMap'>>;
  return `cutout|${t.map?.uuid ?? ''}|${t.alphaMap?.uuid ?? ''}|${surface.alphaTest}`;
}

interface CrowdPartition {
  readonly geometry: THREE.BufferGeometry;
  readonly materials: THREE.Material[];
}

// The crowd owns one attribute copy per source. Geometry views only own their
// group lists and are always disposed together, never with the template.
function partitionCrowdMesh(mesh: THREE.Mesh, binding: CrowdSkinBinding, hasSkin: boolean) {
  const base = mesh.geometry.clone();
  const sources = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const byKey = new Map<string, CrowdPartition>();
  const slots = sources.map((surface) => {
    const key = shadowInputKey(surface);
    let part = byKey.get(key);
    if (!part) {
      const geometry = byKey.size ? new THREE.BufferGeometry() : base;
      if (geometry !== base) {
        geometry.index = base.index;
        geometry.attributes = { ...base.attributes };
        geometry.morphAttributes = base.morphAttributes;
        geometry.morphTargetsRelative = base.morphTargetsRelative;
        geometry.setDrawRange(base.drawRange.start, base.drawRange.count);
      }
      geometry.clearGroups();
      part = { geometry, materials: [] };
      byKey.set(key, part);
    }
    const local = part.materials.push(patchCrowdMaterial(surface, binding, hasSkin)) - 1;
    return { part, local };
  });
  for (const group of mesh.geometry.groups) {
    const slot = slots[group.materialIndex ?? 0];
    if (slot) slot.part.geometry.addGroup(group.start, group.count, slot.local);
  }
  return byKey.values();
}

class CrowdInstances {
  readonly meshes: THREE.InstancedMesh[] = [];
  readonly tinted: THREE.InstancedBufferAttribute[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly batches: {
    source: THREE.InstancedMesh;
    offset: THREE.Matrix4;
    bounds: CrowdBounds;
    parts: THREE.InstancedMesh[];
  }[] = [];
  private first = Infinity;
  private last = -1;

  constructor(
    private readonly capacity: number,
    private readonly binding: CrowdSkinBinding,
    private readonly clip: THREE.InstancedBufferAttribute,
    private readonly state: THREE.InstancedBufferAttribute,
  ) {}

  add(mesh: THREE.Mesh, offset: THREE.Matrix4, name: string, root: THREE.Group): void {
    const hasSkin = Boolean(
      mesh.geometry.attributes.skinIndex && mesh.geometry.attributes.skinWeight,
    );
    const parts: THREE.InstancedMesh[] = [];
    for (const { geometry, materials } of partitionCrowdMesh(mesh, this.binding, hasSkin)) {
      geometry.setAttribute('aBatClip', this.clip);
      geometry.setAttribute('aBatState', this.state);
      const surface = materials[0]!;
      const material = Array.isArray(mesh.material) ? materials : surface;
      this.materials.push(...materials);
      const inst = new THREE.InstancedMesh(geometry, material, parts.length ? 0 : this.capacity);
      if (parts.length) inst.instanceMatrix = parts[0]!.instanceMatrix;
      inst.count = this.capacity;
      inst.name = parts.length ? name + '_' + parts.length : name;
      inst.frustumCulled = false;
      inst.castShadow = true;
      inst.receiveShadow = true;
      ensureInstancedWetExposureAttr(inst);
      markPointCasterDynamic(inst);
      if (hasSkin) {
        const [depth, distance] = createCrowdShadowMaterials(surface, this.binding);
        inst.customDepthMaterial = depth;
        inst.customDistanceMaterial = distance;
        this.materials.push(depth, distance);
      }
      if (!isCutout(surface)) {
        inst.instanceColor = new THREE.InstancedBufferAttribute(
          new Float32Array(this.capacity * 3).fill(1),
          3,
        );
        inst.instanceColor.setUsage(THREE.DynamicDrawUsage);
        this.tinted.push(inst.instanceColor);
      }
      parts.push(inst);
      this.meshes.push(inst);
      root.add(inst);
    }
    const source = parts[0];
    if (!source) return;
    const bounds = new CrowdBounds(source);
    for (const part of parts) {
      part.geometry.boundingBox = source.geometry.boundingBox;
      part.geometry.boundingSphere = source.geometry.boundingSphere;
      part.boundingBox = new THREE.Box3();
      part.boundingSphere = new THREE.Sphere();
      bindPointCasterBox(part, part.boundingBox);
    }
    this.batches.push({ source, offset, bounds, parts });
  }

  setMatrix = (index: number, matrix: THREE.Matrix4): void => {
    if (!Number.isInteger(index) || index < 0 || index >= this.capacity) return;
    for (const { source, offset, bounds } of this.batches) {
      source.setMatrixAt(index, INSTANCE_SCRATCH.world.multiplyMatrices(matrix, offset));
      bounds.invalidate(index);
    }
    this.first = Math.min(index, this.first);
    this.last = Math.max(index, this.last);
  };

  commit(count: number, countChanged = false): void {
    if (this.last < 0 && !countChanged) return;
    for (const { source, bounds, parts } of this.batches) {
      if (this.last >= 0) {
        const attr = source.instanceMatrix;
        // Coalesce outstanding writes even while the root is hidden and no upload runs.
        const pending = attr.updateRanges[0];
        const start = Math.min(this.first * 16, pending?.start ?? Infinity);
        const end = Math.max((this.last + 1) * 16, pending ? pending.start + pending.count : 0);
        attr.clearUpdateRanges();
        attr.addUpdateRange(start, end - start);
        attr.needsUpdate = true;
      }
      const extent = bounds.resolve(count);
      for (const mesh of parts) {
        mesh.count = count;
        mesh.boundingBox!.copy(extent.box);
        mesh.boundingSphere!.copy(extent.sphere);
      }
    }
    this.first = Infinity;
    this.last = -1;
  }

  dispose(): void {
    for (const mesh of this.meshes) {
      mesh.removeFromParent();
      mesh.customDepthMaterial = undefined;
      mesh.customDistanceMaterial = undefined;
      mesh.dispose();
      mesh.geometry.dispose();
    }
    for (const m of this.materials) m.dispose();
    this.binding.batTex.dispose();
    this.meshes.length = this.tinted.length = this.batches.length = this.materials.length = 0;
  }
}

function createCrowdBinding(
  id: string,
  crowd: AshfoxCrowdMeta,
  batWords: Uint16Array,
): CrowdSkinBinding {
  const expected = crowd.width * crowd.height * 4;
  if (batWords.length < expected) throw new Error(`Ashfox BAT texture truncated for ${id}`);
  const batTex = new THREE.DataTexture(
    batWords.subarray(0, expected),
    crowd.width,
    crowd.height,
    THREE.RGBAFormat,
    threeAdapter().renderer.halfFloatType,
  );
  batTex.minFilter = THREE.NearestFilter;
  batTex.magFilter = THREE.NearestFilter;
  batTex.generateMipmaps = false;
  batTex.flipY = false;
  batTex.needsUpdate = true;
  return {
    batTex,
    timeRef: { value: 0 },
    normScale: crowd.normalScale
      ? new THREE.Vector3(crowd.normalScale[0], crowd.normalScale[1], crowd.normalScale[2])
      : new THREE.Vector3(1, 1, 1),
  };
}

class BatCrowd implements AshfoxCrowdHandle {
  readonly root = new THREE.Group();
  readonly meshes: THREE.InstancedMesh[];
  readonly clipNames: string[];
  readonly drawCalls: number;
  private readonly instances: CrowdInstances;
  private readonly clip: THREE.InstancedBufferAttribute;
  private readonly state: THREE.InstancedBufferAttribute;
  private readonly timeRef: { value: number };
  private activeCount: number;
  private dirtyAnim = false;
  private dirtyColor = false;
  private disposed = false;

  constructor(
    readonly id: string,
    template: AshfoxTemplate,
    private readonly crowd: AshfoxCrowdMeta,
    batWords: Uint16Array,
    readonly capacity: number,
    defaultName: string | undefined,
  ) {
    const binding = createCrowdBinding(id, crowd, batWords);
    this.timeRef = binding.timeRef;
    this.activeCount = capacity;
    this.clipNames = Object.keys(crowd.clips).sort();
    this.clip = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(
      THREE.DynamicDrawUsage,
    );
    this.state = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(
      THREE.DynamicDrawUsage,
    );
    this.instances = new CrowdInstances(capacity, binding, this.clip, this.state);
    this.meshes = this.instances.meshes;
    this.root.name = id + '_crowd';
    template.scene.updateMatrixWorld(true);
    const toRoot = template.scene.matrixWorld.clone().invert();
    template.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !obj.visible || isSecondaryLod(obj, template.scene)) return;
      this.instances.add(
        mesh,
        toRoot.clone().multiply(mesh.matrixWorld),
        (mesh.name || id) + '_crowd_instances',
        this.root,
      );
    });

    this.drawCalls = this.meshes.length;
    const name = defaultName && crowd.clips[defaultName] ? defaultName : this.clipNames[0];
    const identity = new THREE.Matrix4();
    for (let i = 0; i < capacity; i++) {
      this.setMatrix(i, identity);
      if (name) this.play(i, name);
    }
    this.commit();
    // Three uploads the full buffer at creation without clearing queued ranges.
    for (const mesh of this.meshes) mesh.instanceMatrix.clearUpdateRanges();
  }

  get count() {
    return this.activeCount;
  }

  setMatrix = (index: number, matrix: THREE.Matrix4): void =>
    this.instances.setMatrix(index, matrix);

  setTransform(
    index: number,
    position: readonly [number, number, number],
    rotation?: readonly [number, number, number],
    scale?: readonly [number, number, number],
  ): void {
    const s = INSTANCE_SCRATCH;
    s.pos.set(...position);
    s.quat.setFromEuler(rotation ? s.euler.set(...rotation) : s.euler.set(0, 0, 0));
    s.scale.set(scale?.[0] ?? 1, scale?.[1] ?? 1, scale?.[2] ?? 1);
    this.setMatrix(index, s.matrix.compose(s.pos, s.quat, s.scale));
  }

  play(index: number, name: string, opts?: Parameters<AshfoxCrowdHandle['play']>[2]): boolean {
    if (index < 0 || index >= this.capacity) return false;
    const clip = this.crowd.clips[name];
    if (!clip) return false;
    this.clip.setXYZW(
      index,
      clip.startRow,
      clip.frameCount,
      clip.durationSeconds,
      (opts?.loop ?? clip.loop === 'loop') ? 1 : 0,
    );
    this.state.setXYZW(index, this.timeRef.value - (opts?.phase ?? 0), opts?.speed ?? 1, 0, 0);
    this.dirtyAnim = true;
    return true;
  }

  setInstanceColor(index: number, r: number, g: number, b: number): void {
    if (index < 0 || index >= this.capacity) return;
    const tr = crowdTint(r),
      tg = crowdTint(g),
      tb = crowdTint(b);
    for (const attr of this.instances.tinted) attr.setXYZ(index, tr, tg, tb);
    this.dirtyColor = true;
  }

  setCount(nextCount: number): void {
    if (Number.isNaN(nextCount)) return;
    const count = Math.max(0, Math.min(this.capacity, Math.floor(nextCount)));
    if (count === this.activeCount) return;
    this.activeCount = count;
    this.instances.commit(count, true);
  }

  update(dt: number): void {
    if (dt > 0) {
      this.timeRef.value += dt;
      for (const mesh of this.meshes) if (mesh.customDistanceMaterial) markPointCasterMotion(mesh);
    }
    this.commit();
  }

  commit = (): void => {
    this.instances.commit(this.activeCount);
    if (this.dirtyAnim) {
      this.clip.needsUpdate = true;
      this.state.needsUpdate = true;
      this.dirtyAnim = false;
    }
    if (this.dirtyColor) {
      for (const attr of this.instances.tinted) attr.needsUpdate = true;
      this.dirtyColor = false;
    }
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.removeFromParent();
    this.instances.dispose();
  }
}

const crowdTint = (v: number): number =>
  Number.isFinite(v) ? Math.min(1, Math.max(CROWD_TINT_MIN, v)) : 1;

export function createCrowdGroup(
  id: string,
  template: AshfoxTemplate,
  crowd: AshfoxCrowdMeta,
  batWords: Uint16Array,
  maxCount: number,
  parent: THREE.Object3D,
  opts?: Pick<AshfoxCrowdOptions, 'defaultClip'>,
): AshfoxCrowdHandle {
  const capacity = Math.max(0, Math.floor(maxCount));
  const handle = new BatCrowd(id, template, crowd, batWords, capacity, opts?.defaultClip);
  parent.add(handle.root);
  return {
    id,
    root: handle.root,
    meshes: handle.meshes,
    capacity,
    get count() {
      return handle.count;
    },
    drawCalls: handle.drawCalls,
    clipNames: handle.clipNames,
    setMatrix: handle.setMatrix,
    setTransform: handle.setTransform.bind(handle),
    play: handle.play.bind(handle),
    setCount: handle.setCount.bind(handle),
    setInstanceColor: handle.setInstanceColor.bind(handle),
    commit: handle.commit,
    update: handle.update.bind(handle),
    dispose: handle.dispose.bind(handle),
  };
}
