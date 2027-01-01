import { requireSimulationModule } from '../../spec/simulation';
import { templatePoses } from './actorPose';
import { poseTime, type AshfoxPoseRig } from './pose';
import {
  createCrowdLayer,
  bindPaintTracks,
  ambientLayer,
  stepAmbient,
  paintWord,
  prepareCrowdLayer,
  detachCrowdLayer,
  stepCrowdLayer,
  deliverCrowdLayer,
} from './actor';
import { animationActions } from './glbPrepare';
import { createTravelScratch } from './travel';
import type { ActorServices, CueSource } from './gameplay/feedback';
import type { AshfoxActor, AshfoxCueRecord, AshfoxCueCallback } from './types';
import * as THREE from 'three';
import {
  bindCrowdSkin,
  createCrowdBinding,
  crowdSkins,
  crowdDrawCalls,
  type CrowdSkinBinding,
  queueCrowdSlot,
  validCrowdSlot,
} from './crowdUpdates';
import { CrowdBounds } from './crowdBounds';
import { bindPointCasterBox, markPointCasterDynamic, markPointCasterMotion } from './shadowCasters';
import { threeAdapter, type ThreeProgramHook } from './adapter';
import { INSTANCE_SCRATCH, type AshfoxTemplate } from './assets';
import { splitAerialMaterialState, visitTemplateMeshes } from './helpers';
import { commitCrowdMatrix, ensureInstancedWetExposureAttr } from './worldWetExposure';
import type {
  AshfoxCrowdClipMeta,
  AshfoxCrowdHandle,
  AshfoxCrowdMeta,
  AshfoxCrowdOptions,
} from './types';
import { ChannelColors, channelGeometries, channelTargets, type ChannelRows } from './channels';

const CROWD_SKIN_KEY = 'ashfox-crowd-bat-v7';
const CROWD_RIGID_KEY = 'ashfox-crowd-rigid-v1';
// Per-channel tint floor: instances shift subtly below the authored albedo and never brighten it.
const CROWD_TINT_MIN = 0.72;

type CompileHook = NonNullable<ThreeProgramHook['compile']>;
type CacheKeyHook = NonNullable<ThreeProgramHook['cacheKey']>;

function injectCrowdSkin(
  shader: THREE.WebGLProgramParametersWithUniforms,
  binding: CrowdSkinBinding,
): void {
  bindCrowdSkin(shader.uniforms, binding);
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

interface CrowdHost {
  readonly services: ActorServices;
  mount(): AshfoxActor;
}

interface CrowdMember extends CueSource {
  root: THREE.Object3D;
  listeners: Map<string, Set<AshfoxCueCallback>>;
  services?: ActorServices;
  vPos: THREE.Vector3;
  vDir: THREE.Vector3;
  slot: ReturnType<typeof createCrowdLayer>;
  ambient?: ReturnType<typeof ambientLayer>;
  seed: number;
  bat?: AshfoxCrowdClipMeta;
  actor?: AshfoxActor;
  targets?: Map<string, THREE.Object3D>;
}

function crowdCues(source: THREE.AnimationClip | null | undefined): readonly AshfoxCueRecord[] {
  return (source?.userData.ashfoxCues as readonly AshfoxCueRecord[] | undefined) ?? [];
}

function crowdFrame(clip: AshfoxCrowdClipMeta, time: number) {
  return (
    clip.startRow + (clip.frameCount - 1) * (clip.durationSeconds ? time / clip.durationSeconds : 0)
  );
}
interface CrowdAnchor {
  index: number;
  bind: THREE.Matrix4;
}

function sampleCrowdAnchor(
  binding: CrowdSkinBinding,
  anchor: CrowdAnchor,
  frame: number,
  matrix: THREE.Matrix4,
) {
  const width = binding.batTex.image.width;
  const first = (Math.floor(frame) * width + anchor.index * 3) * 4;
  const next = (Math.ceil(frame) * width + anchor.index * 3) * 4;
  const t = frame - Math.floor(frame);
  matrix.identity();
  for (let i = 0; i < 12; i++) {
    const a = THREE.DataUtils.fromHalfFloat(binding.words[first + i]!);
    const b = THREE.DataUtils.fromHalfFloat(binding.words[next + i]!);
    matrix.elements[(i % 4) * 4 + Math.floor(i / 4)] = a + (b - a) * t;
  }
  matrix.multiply(anchor.bind);
}

function batTargets(rig: AshfoxPoseRig, skin: THREE.Skeleton, anchors: Map<string, CrowdAnchor>) {
  for (const [index, i] of rig.skin.entries()) {
    const bind = skin.boneInverses[index]!.clone().invert();
    const id = rig.joints[i]!.id;
    if (id) anchors.set(id, { index, bind });
    for (const [name, socket] of Object.entries(rig.sockets)) {
      const j = rig.joints[socket]!;
      if (j.parent !== i) continue;
      const local = new THREE.Matrix4().compose(
        new THREE.Vector3().fromArray(j.rest.translation),
        new THREE.Quaternion().fromArray(j.rest.rotation),
        new THREE.Vector3().fromArray(j.rest.scale),
      );
      anchors.set(name, { index, bind: bind.clone().multiply(local) });
    }
  }
}

function verifyCrowdClips(
  binding: CrowdSkinBinding,
  actions: Map<string, THREE.AnimationClip>,
  host?: CrowdHost,
) {
  for (const [name, clip] of binding.clips) {
    const glb = actions.get(name);
    if (
      (host || glb) &&
      (glb?.name !== clip.clipId ||
        glb.userData.ashfoxDurationSeconds !== clip.durationSeconds ||
        glb.userData.ashfoxLoop !== clip.loop)
    )
      throw new Error('Mismatched crowd action ' + name);
  }
}

class BatCrowd implements AshfoxCrowdHandle {
  readonly root = new THREE.Group();
  readonly meshes: THREE.InstancedMesh[] = [];
  private tint?: THREE.InstancedBufferAttribute;
  private readonly materials: THREE.Material[] = [];
  private readonly batches: {
    offset: THREE.Matrix4;
    bounds: CrowdBounds;
    parts: THREE.InstancedMesh[];
  }[] = [];
  readonly clipNames: string[];
  get drawCalls(): number {
    for (let parent = this.root.parent; parent; parent = parent.parent) {
      if (!parent.visible) return 0;
    }
    let calls = 0;
    this.root.traverseVisible((node) => {
      if (node instanceof THREE.Mesh) calls += crowdDrawCalls(node);
    });
    return calls;
  }

  private readonly frame: THREE.InstancedBufferAttribute;
  private readonly paint?: THREE.InstancedBufferAttribute;
  private readonly rows?: THREE.InstancedBufferAttribute;
  private readonly rowsOf = new Set<ChannelRows>();
  private readonly coloured = new Map<number, ChannelColors>();
  private readonly members: (CrowdMember | undefined)[] = [];
  private readonly actions: Map<string, THREE.AnimationClip>;
  private readonly anchors = new Map<string, CrowdAnchor>();
  private readonly binding: CrowdSkinBinding;
  private readonly scratch = createTravelScratch();
  private readonly hidden = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly vPos = new THREE.Vector3();
  private readonly vDir = new THREE.Vector3();
  private mounted = 0;
  private activeCount: number;
  private dirtyMatrix = false;
  private dirtyFrame = false;
  private dirtyColor = false;
  private disposed = false;

  constructor(
    readonly id: string,
    template: AshfoxTemplate,
    crowd: AshfoxCrowdMeta,
    batWords: Uint16Array,
    readonly capacity: number,
    private readonly options?: Partial<AshfoxCrowdOptions>,
    private readonly host?: CrowdHost,
  ) {
    this.binding = createCrowdBinding(id, crowd, batWords);

    const loaded = templatePoses.get(template.scene);
    const animations = loaded?.animations ?? template.animations;
    this.actions = animationActions(animations);
    verifyCrowdClips(this.binding, this.actions, host);
    if (
      !Number.isSafeInteger(options?.individualCapacity ?? 0) ||
      (options?.individualCapacity ?? 0) < 0
    )
      throw new RangeError('Invalid individual actor capacity');
    this.activeCount = capacity;
    this.clipNames = [...this.binding.clips.keys()].sort();
    this.frame = new THREE.InstancedBufferAttribute(
      new Float32Array(capacity).fill(-1),
      1,
    ).setUsage(THREE.DynamicDrawUsage);
    if (bindPaintTracks(template.scene, animations)) {
      this.paint = new THREE.InstancedBufferAttribute(new Uint32Array(capacity), 1).setUsage(
        THREE.DynamicDrawUsage,
      );
    }
    visitTemplateMeshes(template.scene, (mesh) => {
      const rows = channelGeometries.get(mesh.geometry);
      if (rows) this.rowsOf.add(rows);
    });
    if (this.rowsOf.size)
      this.rows = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(
        THREE.DynamicDrawUsage,
      );
    this.root.name = id + '_crowd';
    const rig = loaded?.rig;
    visitTemplateMeshes(template.scene, (mesh, offset) => {
      const skin = (mesh as THREE.SkinnedMesh).skeleton;
      if (rig && skin && !this.anchors.size) batTargets(rig, skin, this.anchors);
      this.addBatch(mesh, offset);
    });

    const name = options?.defaultClip;
    if (name !== undefined && !this.binding.clips.has(name))
      throw new Error('Missing default action ' + name);
    for (let i = 0; i < capacity; i++) {
      if (name !== undefined) this.play(i, name);
      else this.writeMatrix(i, this.memberAt(i).root.matrix);
    }
    this.commit();
    // Three uploads the full buffer at creation without clearing queued ranges.
    this.frame.clearUpdateRanges();
    this.paint?.clearUpdateRanges();
    for (const { parts } of this.batches) parts[0]!.instanceMatrix.clearUpdateRanges();
  }

  private addBatch(mesh: THREE.Mesh, offset: THREE.Matrix4): void {
    const name = (mesh.name || this.id) + '_crowd_instances';
    const hasSkin = Boolean(
      mesh.geometry.attributes.skinIndex && mesh.geometry.attributes.skinWeight,
    );
    const parts: THREE.InstancedMesh[] = [];
    for (const { geometry, materials } of partitionCrowdMesh(mesh, this.binding, hasSkin)) {
      geometry.setAttribute('aBatFrame', this.frame);
      if (this.paint) geometry.setAttribute('aPaint', this.paint);
      if (this.rows) geometry.setAttribute('aRow', this.rows);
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
        crowdSkins.set(inst, this.binding);
        const [depth, distance] = createCrowdShadowMaterials(surface, this.binding);
        inst.customDepthMaterial = depth;
        inst.customDistanceMaterial = distance;
        this.materials.push(depth, distance);
      }
      if (!isCutout(surface)) {
        this.tint ??= new THREE.InstancedBufferAttribute(
          new Float32Array(this.capacity * 3).fill(1),
          3,
        ).setUsage(THREE.DynamicDrawUsage);
        inst.instanceColor = this.tint;
      }
      parts.push(inst);
      this.meshes.push(inst);
      this.root.add(inst);
    }
    const source = parts[0];
    if (!source) return;
    const bounds = new CrowdBounds(
      source,
      this.binding.words,
      this.binding.batTex.image.width,
      this.binding.clips.values(),
    );
    for (const part of parts) {
      part.geometry.boundingBox = source.geometry.boundingBox;
      part.geometry.boundingSphere = source.geometry.boundingSphere;
      part.boundingBox = new THREE.Box3();
      part.boundingSphere = new THREE.Sphere();
      bindPointCasterBox(part, part.boundingBox);
    }
    this.batches.push({ offset, bounds, parts });
  }

  private writeMatrix(index: number, matrix: THREE.Matrix4): void {
    for (const { parts, offset, bounds } of this.batches) {
      const source = parts[0]!;
      INSTANCE_SCRATCH.writeMatrix(source, index, matrix, offset);
      queueCrowdSlot(source.instanceMatrix, index);
      bounds.invalidate(index);
    }
    this.dirtyMatrix = true;
  }

  private commitMatrices(): void {
    for (const { bounds, parts } of this.batches) {
      if (this.dirtyMatrix) commitCrowdMatrix(parts[0]!.instanceMatrix);
      const extent = bounds.resolve(this.activeCount);
      for (const mesh of parts) {
        mesh.count = this.activeCount;
        mesh.boundingBox!.copy(extent.box);
        mesh.boundingSphere!.copy(extent.sphere);
      }
    }
    this.dirtyMatrix = false;
  }

  get count() {
    return this.activeCount;
  }

  setMatrix = (index: number, matrix: THREE.Matrix4): void => {
    if (this.disposed || !validCrowdSlot(index, this.capacity)) return;
    const member = this.memberAt(index);
    member.root.matrix.copy(matrix);
    if (member.actor) {
      member.actor.root.matrix.copy(matrix);
      member.actor.root.matrixWorldNeedsUpdate = true;
    } else this.writeMatrix(index, matrix);
  };

  setTransform = INSTANCE_SCRATCH.transformSetter((index, matrix) => this.setMatrix(index, matrix));

  private memberAt(index: number, seed?: number) {
    const current = this.members[index];
    if (current) {
      if (!current.slot.generation && seed !== undefined)
        current.ambient = ambientLayer(this.actions, seed);
      return current;
    }
    const root = new THREE.Object3D();
    root.matrixAutoUpdate = false;
    root.matrixWorldAutoUpdate = false;
    const listeners = new Map<string, Set<AshfoxCueCallback>>();
    const receive = this.options?.onCue;
    if (receive) listeners.set('*', new Set([(event) => receive(index, event)]));
    const member: CrowdMember = {
      root,
      ambient: this.paint && ambientLayer(this.actions, seed ?? index + 1),
      listeners,
      cueOwner: {},
      world: this.options?.world,
      services: this.host?.services,
      vPos: this.vPos,
      vDir: this.vDir,
      slot: createCrowdLayer(),
      seed: 0,
    };
    if (member.ambient) this.sample(index, member);
    this.members[index] = member;
    return member;
  }

  private writeSample(index: number, member?: CrowdMember) {
    const frame = member?.bat ? crowdFrame(member.bat, member.slot.time) : -1;
    if (this.frame.getX(index) !== Math.fround(frame)) {
      this.frame.setX(index, frame);
      queueCrowdSlot(this.frame, index);
      this.dirtyFrame = true;
    }
    if (!this.paint) return;
    const word = member ? paintWord(member.slot, member.ambient) : 0;
    if (word === this.paint.getX(index)) return;
    this.paint.setX(index, word);
    queueCrowdSlot(this.paint, index);
    this.paint.needsUpdate = true;
  }

  private sample(index: number, member: CrowdMember, interrupt = false) {
    const { slot, actor, root } = member;
    if (!actor) this.writeSample(index, member);
    if (!slot.cues.length || (!interrupt && !slot.queued && slot.ownsCues)) return;
    root.matrixWorld.multiplyMatrices(this.root.matrixWorld, root.matrix);
  }

  private bindTargets(member: CrowdMember, clip: AshfoxCrowdClipMeta) {
    const { slot, root } = member;
    slot.cues = crowdCues(slot.sourceClip).map((cue) => {
      if (!cue.anchor) return cue;
      const targets = (member.targets ??= new Map());
      let target = targets.get(cue.anchor);
      if (!target) {
        target = new THREE.Object3D();
        target.matrixAutoUpdate = false;
        root.add(target);
        targets.set(cue.anchor, target);
      }
      const anchor = this.anchors.get(cue.anchor)!;
      return {
        ...cue,
        target,
        sampleAnchor: () => {
          sampleCrowdAnchor(this.binding, anchor, crowdFrame(clip, slot.time), target.matrix);
          target.matrixWorldNeedsUpdate = true;
        },
      };
    });
  }

  private prepareMount(
    current: AshfoxActor | undefined,
    source: THREE.AnimationClip | undefined,
    duration: number,
    mask?: readonly string[],
  ) {
    if (
      !current &&
      (!this.host || this.mounted >= (this.options?.individualCapacity ?? this.capacity))
    )
      throw new RangeError('Insufficient individual actor capacity for ' + this.id);
    const actor = current ?? this.host!.mount();
    try {
      return {
        actor,
        apply: prepareCrowdLayer(actor, source!, duration, mask),
      };
    } catch (error) {
      if (!current) actor.dispose();
      throw error;
    }
  }

  private mount(index: number, member: CrowdMember, actor: AshfoxActor) {
    this.mounted++;
    member.actor = actor;
    actor.root.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      node.castShadow = node.receiveShadow = true;
      // The rest-pose sphere can miss a reach, lunge or final held pose.
      if (node instanceof THREE.SkinnedMesh) node.frustumCulled = false;
    });
    actor.root.matrixAutoUpdate = false;
    actor.root.matrix.copy(member.root.matrix);
    actor.root.visible = index < this.activeCount;
    this.root.add(actor.root);
    this.writeMatrix(index, this.hidden);
  }

  promote(index: number) {
    const member = this.members[index];
    if (!member?.slot.sourceClip) throw new RangeError('Missing crowd action at slot ' + index);
    if (member.actor) return member.actor;
    const { actor, apply } = this.prepareMount(
      undefined,
      member.slot.sourceClip,
      member.slot.duration,
    );
    this.mount(index, member, actor);
    apply(member.slot, member.ambient);
    this.commit();
    this.coloured.get(index)?.refresh();
    return actor;
  }

  colors(index: number): ChannelColors {
    if (!validCrowdSlot(index, this.capacity)) throw new RangeError('Missing crowd slot ' + index);
    let colors = this.coloured.get(index);
    if (!colors) {
      colors = new ChannelColors(() => {
        const actor = this.members[index]?.actor;
        const shared = [...this.rowsOf].map((rows) => ({
          rows,
          assign: (row: number) => {
            this.rows!.setX(index, row);
            this.rows!.needsUpdate = true;
          },
        }));
        return actor ? [...shared, ...channelTargets(actor.root)] : shared;
      });
      this.coloured.set(index, colors);
    }
    return colors;
  }

  demote(index: number) {
    const member = this.members[index];
    if (!member?.actor || !member.bat) return false;
    this.unmount(member);
    this.bindTargets(member, member.bat);
    this.writeMatrix(index, member.root.matrix);
    this.sample(index, member);
    this.commit();
    return true;
  }

  private unmount(member: CrowdMember) {
    if (!member.actor) return;
    detachCrowdLayer(member.actor);
    member.actor.dispose();
    member.actor = undefined;
    this.mounted--;
  }

  playback(index: number) {
    const member = this.members[index];
    if (!member?.slot.clipName) return;
    const { clipName: clip, time, cycle, timeScale } = member.slot;
    return {
      clip,
      time,
      cycle,
      timeScale,
      seed: member.seed,
      individual: !!member.actor,
    };
  }

  private stop(index: number, member: CrowdMember) {
    const { slot } = member;
    if (slot.open.size) {
      // An interrupt uses the current pose target, even if the window opened on another rig.
      for (const cue of slot.cues) {
        if (cue.edge === 'open' && slot.open.has(cue.eventId)) slot.open.set(cue.eventId, cue);
      }
      this.sample(index, member, true);
    }
    deliverCrowdLayer(member, slot, 'stop');
  }

  remove(index: number) {
    // Colours go with the member; the next one in the slot starts from the defaults.
    this.coloured.get(index)?.reset();
    const member = this.members[index];
    if (!member) return;
    this.members[index] = undefined;
    this.stop(index, member);
    this.unmount(member);
    member.services?.retireOwner(member.cueOwner);
    member.services?.feedback.impacts.release(member.root.uuid, 0);
    this.writeMatrix(index, this.hidden);
    this.writeSample(index);
    this.setInstanceColor(index, 1, 1, 1);
  }

  play(index: number, name: string, opts?: Parameters<AshfoxCrowdHandle['play']>[2]): boolean {
    if (this.disposed || !validCrowdSlot(index, this.capacity)) return false;
    const seed = opts?.seed ?? 0;
    const variant = (Math.imul(seed, 0x9e3779b1) >>> 0) % (1 + (opts?.variants?.length ?? 0));
    const selected = variant ? opts!.variants![variant - 1]! : name;
    const clip = this.binding.clips.get(selected);
    if (!clip) return false;
    const phase = opts?.phase ?? 0;
    const speed = opts?.speed ?? 1;
    const duration = clip.durationSeconds;
    const loop = opts?.loop ?? clip.loop === 'loop';
    if (!Number.isFinite(speed) || speed <= 0) throw new RangeError('Invalid crowd speed');
    const [cycle, time] = poseTime(phase, duration, loop);
    const source = this.actions.get(selected);
    const curve = source?.userData.ashfoxTravel;
    if (opts?.travel && !curve) throw new RangeError('Missing crowd travel curve');
    const bat =
      opts?.requires?.length ||
      opts?.mask ||
      crowdCues(source).some(({ anchor }) => anchor && !this.anchors.has(anchor))
        ? undefined
        : clip;
    const current = this.members[index];
    const prepared =
      !bat || current?.actor
        ? this.prepareMount(current?.actor, source, duration, opts?.mask)
        : undefined;
    const member = this.memberAt(index, opts?.seed);
    if (prepared && !member.actor) this.mount(index, member, prepared.actor);
    else if (!current) this.writeMatrix(index, member.root.matrix);
    const slot = member.slot;
    this.stop(index, member);
    if (member.actor) detachCrowdLayer(member.actor);
    member.seed = seed;
    member.bat = bat;
    Object.assign(slot, {
      clipName: selected,
      sourceClip: source,
      duration,
      time,
      loop,
      cycle,
      timeScale: speed,
      weight: 1,
      generation: slot.generation + 1,
      curve,
      travel: opts?.travel,
    });
    if (prepared) prepared.apply(slot, member.ambient);
    else this.bindTargets(member, clip);
    this.sample(index, member);
    deliverCrowdLayer(member, slot, 'start');
    return true;
  }
  setInstanceColor(index: number, r: number, g: number, b: number): void {
    if (!this.tint || !validCrowdSlot(index, this.capacity)) return;
    this.tint.setXYZ(index, crowdTint(r), crowdTint(g), crowdTint(b));
    queueCrowdSlot(this.tint, index);
    this.dirtyColor = true;
  }

  setCount(nextCount: number): void {
    if (Number.isNaN(nextCount)) return;
    const count = Math.max(0, Math.min(this.capacity, Math.floor(nextCount)));
    if (count === this.activeCount) return;
    for (let i = Math.min(this.activeCount, count); i < Math.max(this.activeCount, count); i++) {
      const actor = this.members[i]?.actor;
      if (actor) actor.root.visible = i < count;
    }
    this.activeCount = count;
    this.commitMatrices();
  }

  update(dt: number): void {
    if (dt > 0 && Number.isFinite(dt)) {
      this.root.updateWorldMatrix(true, false);
      for (let i = 0; i < this.members.length; i++) {
        const member = this.members[i];
        if (!member) continue;
        const { slot, ambient, actor } = member;
        if (ambient) stepAmbient(ambient, dt);
        if (slot.clipName) stepCrowdLayer(slot, dt, this.scratch, actor);
        if (slot.clipName || ambient) this.sample(i, member);
        if (slot.queued) deliverCrowdLayer(member, slot, 'advance');
      }
    }
    this.flush(dt > 0);
  }

  commit = (): void => this.flush(false);

  private flush(advanced: boolean): void {
    if (this.dirtyMatrix) this.commitMatrices();
    if (advanced || this.dirtyFrame) {
      for (const mesh of this.meshes) if (mesh.customDistanceMaterial) markPointCasterMotion(mesh);
    }
    if (this.dirtyFrame) this.frame.needsUpdate = true;
    this.dirtyFrame = false;
    if (this.dirtyColor && this.tint) {
      this.tint.needsUpdate = true;
      this.dirtyColor = false;
    }
  }

  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    for (let i = 0; i < this.members.length; i++) this.remove(i);
    this.members.length = 0;
    this.root.removeFromParent();
    for (const mesh of this.meshes) {
      mesh.removeFromParent();
      mesh.customDepthMaterial = undefined;
      mesh.customDistanceMaterial = undefined;
      mesh.dispose();
      mesh.geometry.dispose();
    }
    for (const m of this.materials) m.dispose();
    this.binding.batTex.dispose();
    this.tint = undefined;
    this.meshes.length = this.batches.length = this.materials.length = 0;
  };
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
  opts?: Partial<AshfoxCrowdOptions>,
  host?: CrowdHost,
): AshfoxCrowdHandle {
  requireSimulationModule();
  const capacity = Math.max(0, Math.floor(maxCount));
  const handle = new BatCrowd(id, template, crowd, batWords, capacity, opts, host);
  parent.add(handle.root);
  return handle;
}
