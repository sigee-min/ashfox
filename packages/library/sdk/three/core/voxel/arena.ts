import * as THREE from 'three';
import { sameBytes } from '../batch';
import type { RegionalUploads } from '../regionalUploads';
import type { VoxelPrimaryView } from './visibility';
import { publishPageCaster } from '../shadowCasters';
import { VoxelTrimPlacement, type VoxelTrimSource } from './trim';

import { bindVoxelProgram, type VoxelTables, type VoxelSource } from './program';
import type { VoxelPageSink, VoxelPoint } from './runtime';

interface VoxelFace {
  reach: number;
  crop?: number;
  /** Its colour is the one a plant above takes at the root. */
  support?: boolean;
  ground: boolean;
  layer: number | null;
  tint?: number;
  uv: readonly number[];
}
interface VoxelDraw {
  at: VoxelPoint;
  frame: { id: bigint; x: number; y: number; z: number; yaw: number };
  terrain: boolean;
  trim?: VoxelTrimPlacement;
}
interface VoxelMount {
  wind: Pick<VoxelTables, 'voxelTime' | 'voxelWind' | 'voxelKept'>;
  uploads: RegionalUploads;
  signal: AbortSignal;
  primary?: VoxelPrimaryView;
  shadowOnly: ReadonlySet<VoxelPoint>;
  renderer: THREE.WebGLRenderer;
  root: THREE.Object3D;
  sources: ReadonlyMap<bigint, VoxelSource>;
  meters: number;
  /** Rechecks residency, permission and the occupant snapshot at publication. */
  current(): boolean;
  material(terrain: boolean, pane: boolean): THREE.Material;
  layers(name: 'terrain' | 'archetype', indices: readonly number[]): Promise<void>;
  prepare(
    mesh: THREE.Mesh,
    bind: () => void,
    kind: 'pane' | 'plants' | 'solid',
  ): ((reach: number) => void) | undefined;
  /** A tile's meshes and how far its plants stand. */
  terrain(at: VoxelPoint): {
    group: THREE.Group;
    kept: VoxelTables['voxelKept'];
    release(): void;
  };
}
function voxelTexture(table: boolean, height: number) {
  const tex = table
    ? new THREE.DataTexture(
        new Uint32Array(64 * height * 4),
        64,
        height,
        THREE.RGBAIntegerFormat,
        THREE.UnsignedIntType,
      )
    : new THREE.DataTexture(new Uint8Array(64 * height * 4), 64, height);
  tex.needsUpdate = true;
  return tex;
}
function voxelSame(a?: ArrayBufferView, b?: ArrayBufferView) {
  if (!a || !b) return a === b;
  return sameBytes(
    new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
    new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
  );
}
/** A page's place in the world, whatever its index in one cover. */
const voxelPlace = ({ frame, at }: VoxelDraw) => frame.id + ':' + at.join();
function voxelWrite(
  renderer: THREE.WebGLRenderer,
  tex: THREE.DataTexture,
  height: number,
  first = 0,
) {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const props = renderer.properties.get(tex) as {
    __webglTexture?: WebGLTexture;
  };
  if (!props.__webglTexture || gl.isContextLost()) return false;
  renderer.state.bindTexture(gl.TEXTURE_2D, props.__webglTexture);
  try {
    const integer = tex.type === THREE.UnsignedIntType;
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      first,
      64,
      height,
      integer ? gl.RGBA_INTEGER : gl.RGBA,
      integer ? gl.UNSIGNED_INT : gl.UNSIGNED_BYTE,
      tex.image.data!,
      first * 256,
    );
    return true;
  } finally {
    renderer.state.unbindTexture();
  }
}

function voxelLayout(capacity: number, triangles: number) {
  const quads = capacity + triangles;
  const indices = new Uint32Array(quads * 6);
  for (let q = 0; q < quads; q++) {
    const n = q * 4;
    indices.set([n, n + 1, n + 2, n, n + 2, n + 3], q * 6);
  }
  const attributes: Record<string, THREE.BufferAttribute> = {};
  // Three selects flat shading when the geometry has no normal plane.
  // All page programs pull the real values from tables by vertex ID.
  for (const [name, size] of Object.entries({
    position: 3,
    normal: 3,
    tangent: 4,
    uv: 2,
    _pom_bounds: 4,
    ashfoxLayer: 1,
  }))
    attributes[name] = new THREE.BufferAttribute(new Float32Array(quads * 4 * size), size);
  return {
    capacity,
    triangles,
    index: new THREE.BufferAttribute(indices, 1),
    attributes,
    lighting: new THREE.BufferAttribute(new Uint8Array(quads * 16), 4, true),
  };
}
class VoxelBank {
  readonly geometry = new THREE.BufferGeometry();
  count = 0;
  // Ground, opaque blocks, masked blocks, then the unsorted pane range.
  readonly ends = new Uint32Array(19);
  // Only the opaque prefix can mix arrays. Each entry retains the source quad
  // ordinal for all four corner samples, including later light-only edits.
  order?: Uint32Array;
  sources = 0;
  groundReach = 0;
  blockReach = 0;
  /** Crossed records at the end of the terrain span. */
  plants = 0;
  /** Sprig records at the end of the masked span, and those only a near eye needs. */
  sprigs = 0;
  near = 0;
  has(surface: number) {
    if (surface === 0 || surface === 4)
      return this.ends[5]! > 0 && this.plants > 0 === (surface === 4);
    if (surface === 3) return this.ends[18]! > this.ends[17]! || !!this.trim?.panes;
    // Both block spans sample the same array. A mask only costs a discard
    // on pages that contain cutouts, never an extra draw on a structure.
    if (this.ends[17]! > this.ends[11]!) return surface === 2;
    return surface === 1 && (this.ends[11]! > this.ends[5]! || !!this.trim?.opaque);
  }
  readonly rows: THREE.DataTexture;
  light: THREE.DataTexture;
  rowsValid = false;
  lightValid = true;
  /** Unbound textures collect a new page in memory and upload it once, if it is drawn. */
  textured = false;
  constructor(
    count: number,
    readonly first: number,
    private readonly terrain: boolean,
    layout: ReturnType<typeof voxelLayout>,
    readonly trim?: VoxelTrimPlacement,
  ) {
    Object.assign(this.geometry.attributes, layout.attributes);
    this.geometry.setIndex(layout.index);
    this.geometry.boundingBox = new THREE.Box3();
    this.geometry.boundingSphere = new THREE.Sphere();
    this.bound();
    this.geometry.setDrawRange(0, 0);
    this.rows = voxelTexture(true, first + Math.max(1, Math.ceil(count / 128)));
    this.rows.image.data![1] = first;
    this.light = voxelTexture(false, terrain ? Math.max(1, Math.ceil(count / 16)) : 195);
    if (terrain)
      for (const name of ['_sky_edge', '_light_st'])
        this.geometry.setAttribute(name, layout.lighting);
  }
  get casterBounds() {
    return this.sprigs ? sprigCasterBounds : brickCasterBounds;
  }
  bound() {
    const { boundingBox, boundingSphere } = this.geometry;
    boundingBox!.copy(this.casterBounds);
    if (this.trim) boundingBox!.union(this.trim.source.bounds);
    boundingBox!.getBoundingSphere(boundingSphere!);
  }
  private splitOpaque(memory: Uint32Array, words: number) {
    const opaque = this.ends[11]!;
    const data = this.rows.image.data!;
    const ground = (q: number) => {
      const lo = memory[words + 2 * q]!;
      if (lo >>> 30 === 3) q -= lo & 8191;
      return data[(64 + (memory[words + 2 * q + 1]! >>> 21)) * 4 + 3] === 0;
    };
    let soil = this.sources === 1 ? opaque : 0;
    if (this.sources === 3) for (let q = 0; q < opaque; q++) if (ground(q)) soil++;
    if (!soil) return;
    if (soil === opaque) {
      this.ends.copyWithin(0, 6, 12);
      this.ends.fill(opaque, 6, 12);
      return;
    }
    const order = new Uint32Array(opaque);
    let start = 0,
      terrain = 0,
      blocks = soil;
    for (let i = 0; i < 6; i++) {
      const end = this.ends[i + 6]!;
      for (let q = start; q < end; q++) order[ground(q) ? terrain++ : blocks++] = q;
      this.ends[i] = terrain;
      this.ends[i + 6] = blocks;
      start = end;
    }
    return order;
  }
  range(memory: Uint32Array, ends: number, count: number, words: number) {
    this.ends.fill(0, 0, 6);
    this.ends.set(memory.subarray(ends, ends + 13), 6);
    const data = this.rows.image.data!;
    const first = this.first * 256;
    const order = this.splitOpaque(memory, words);
    const sorted = order?.length ?? 0;
    for (let q = 0; q < sorted; q++) {
      const src = words + 2 * order![q]!;
      data[first + q * 2] = memory[src]!;
      data[first + q * 2 + 1] = memory[src + 1]!;
    }
    data.set(memory.subarray(words + sorted * 2, words + count * 2), first + sorted * 2);
    this.order = this.terrain ? order : undefined;
    this.count = count + (this.trim?.source.triangles ?? 0);
    this.geometry.setDrawRange(0, this.count * 6);
  }
  get gpuBytes() {
    return this.rows.image.data!.byteLength + this.light.image.data!.byteLength;
  }
  bind(renderer: THREE.WebGLRenderer) {
    this.textured = true;
    renderer.initTexture(this.rows);
    renderer.initTexture(this.light);
  }
  /** Whether both draw the same: every byte the GPU reads and every range cut from it. */
  same(other: VoxelBank) {
    return (
      this.count === other.count &&
      this.plants === other.plants &&
      this.groundReach === other.groundReach &&
      this.blockReach === other.blockReach &&
      voxelSame(this.ends, other.ends) &&
      voxelSame(this.order, other.order) &&
      voxelSame(this.rows.image.data!, other.rows.image.data!) &&
      voxelSame(this.light.image.data!, other.light.image.data!)
    );
  }
  dispose() {
    this.geometry.dispose();
    this.rows.dispose();
    this.light.dispose();
  }
}
// A page replacement changes the brick. Authored trim extending beyond it is
// published separately by the exact carrier row that changed.
const brickCasterBounds = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(16, 16, 16));
/**
 * Writes the quad ranges one draw leaves out: the spans no eye sees here, the near sprigs of a
 * distant page and the panes before its trim. Returns the quads skipped before the panes.
 */
function voxelSkips(
  gaps: Int32Array,
  ends: Uint32Array,
  base: number,
  end: number,
  visible: number,
  sprigs: number,
  near: number,
  panes: number,
) {
  const last = ends[end - 1]!;
  let skipped = 0,
    cursor = 0;
  for (let i = base; i < end; i++) {
    const start = i ? ends[i - 1]! : 0;
    // Sprigs face every eye, wherever the span before them faces.
    const length = ends[i]! - start - (i === 17 ? sprigs : 0);
    if (!length || visible & (1 << (i % 6))) continue;
    gaps[cursor++] = start;
    gaps[cursor++] = length;
    skipped += length;
  }
  if (near) {
    gaps[cursor++] = last - near;
    gaps[cursor++] = near;
  }
  if (panes) {
    gaps[cursor++] = last;
    gaps[cursor] = panes;
  }
  return skipped + near;
}
/** Sprigs reach out of their cells, and the wind moves their tips. */
const sprigCasterBounds = brickCasterBounds.clone().expandByScalar(0.5);
const voxelInverse = new THREE.Matrix4();
const voxelEye = new THREE.Vector3();
function voxelDirections(camera: THREE.Camera, world: THREE.Matrix4) {
  const inverse = voxelInverse.copy(world).invert();
  let high = 0;
  if (camera instanceof THREE.PerspectiveCamera) {
    voxelEye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverse);
    high = 16;
  } else if (camera instanceof THREE.OrthographicCamera) {
    voxelEye.setFromMatrixColumn(camera.matrixWorld, 2).transformDirection(inverse);
  } else return 63;
  let mask = 63;
  for (let axis = 0; axis < 3; axis++) {
    const eye = voxelEye.getComponent(axis);
    if (eye < -1e-6) mask &= ~(2 << (axis * 2));
    if (eye > high + 1e-6) mask &= ~(1 << (axis * 2));
  }
  return mask;
}
/** The row of a palette face as the shaders read it. */
function voxelFaceRow(faces: readonly VoxelFace[], memory: Uint32Array, src: number) {
  const face = faces[memory[src]!]!;
  const packed = memory[src + 1]!,
    rule = memory[src + 2]!;
  // A crossed row carries its crop and the layer of the block it stands on.
  const below = packed >>> 8 ? faces[(packed >>> 8) - 1] : undefined;
  const support = below?.support ? below.layer! + 1 : 0;
  return {
    face,
    rule,
    uv: face.uv[packed & 1]! | (packed & 224),
    tint: face.crop === undefined ? (face.tint ?? 0xffffff) : face.crop + support * 2 ** 24,
    surface: rule > 1 ? 3 : face.ground ? 0 : 1,
  };
}
class VoxelSlot {
  private readonly meshes = new Map<
    number,
    { mesh: THREE.Mesh; publish: ReturnType<VoxelMount['prepare']> }
  >();
  readonly tables: VoxelTables;
  live: VoxelBank;
  private reserve?: VoxelBank;
  /** The commit the live bank draws. */
  revision = 0;
  get gpuBytes() {
    return (
      this.live.gpuBytes + (this.reserve && this.reserve !== this.live ? this.reserve.gpuBytes : 0)
    );
  }
  get spare() {
    return this.reserve!;
  }
  stagedMeshes() {
    return Array.from(this.meshes.values(), ({ mesh }) => mesh);
  }
  stage(count: number, first: number, layout: ReturnType<typeof voxelLayout>) {
    const bank = this.reserve;
    // A page never shown has one bank, and a later commit may resize it.
    const unshown = bank === this.live;
    if (bank) {
      if (
        bank.first === first &&
        bank.rows.image.height === first + Math.max(1, Math.ceil(count / 128)) &&
        (!this.draw.terrain || bank.light.image.height === Math.max(1, Math.ceil(count / 16)))
      )
        return;
      bank.dispose();
    }
    this.reserve = new VoxelBank(count, first, this.draw.terrain, layout, this.draw.trim);
    if (!unshown || bank?.textured) this.reserve.bind(this.mount.renderer);
    if (unshown) this.live = this.reserve;
  }
  geometry = false;
  private readonly terrain?: ReturnType<VoxelMount['terrain']>;
  private get root() {
    return this.terrain?.group ?? this.mount.root;
  }
  constructor(
    private mount: VoxelMount,
    public draw: VoxelDraw,
    layout: ReturnType<typeof voxelLayout>,
    count: number,
    first: number,
    private readonly sprigs: VoxelTables['voxelSprigs'],
  ) {
    this.live = new VoxelBank(count, first, draw.terrain, layout, draw.trim);
    this.reserve = this.live;
    this.tables = {
      ...mount.wind,
      voxelPage: {
        value: new THREE.Vector3(draw.at[0] * 16, draw.at[1] * 16, draw.at[2] * 16),
      },
      voxelCount: { value: 0 },
      voxelGaps: { value: new Int32Array(16) },
      voxelSprigs: sprigs,
      voxelRows: { value: this.live.rows },
      voxelLight: { value: this.live.light },
    };
    if (draw.trim) {
      this.tables.voxelTrim = { value: draw.trim.source.points };
      this.tables.voxelSupport = { value: draw.trim.supports };
    }
    if (draw.trim)
      draw.trim.changed = (bounds) => {
        this.show();
        const solid = this.meshes.get(this.live.has(2) ? 2 : 1)?.mesh;
        if (solid && !bounds.isEmpty()) publishPageCaster(solid, bounds);
      };
    if (draw.terrain) {
      this.terrain = mount.terrain(draw.at);
      this.tables.voxelKept = this.terrain.kept;
    }
  }
  prepare() {
    if (!this.geometry) return;
    for (let surface = 0; surface < 5; surface++)
      if (this.spare.has(surface) && !this.meshes.has(surface))
        this.meshes.set(surface, this.addMesh(surface));
  }
  private addMesh(surface: number) {
    const pane = surface === 3;
    const { draw, mount } = this;
    const { frame } = draw;
    const { yaw } = frame;
    const [x, y, z] = draw.at;
    const px = [x, -z, -x, z][yaw]!,
      pz = [z, x, -z, -x][yaw]!;
    const mesh = new THREE.Mesh(
      this.live.geometry,
      mount.material(surface === 0 || surface === 4, pane),
    );
    if (surface === 4) {
      mesh.material.alphaTest = 0.5;
      mesh.material.side = THREE.DoubleSide;
      // The ground of this page casts as the ground of every other page.
      mesh.material.shadowSide = THREE.BackSide;
    }
    if (surface === 2) {
      mesh.material.alphaTest = 0.5;
      // The opposite face of a closed block would fill the holes in its shadow.
      mesh.material.shadowSide = THREE.FrontSide;
    }
    mesh.position
      .set(frame.x + px * 16, frame.y * 0.5 + y * 16, frame.z + pz * 16)
      .multiplyScalar(mount.meters);
    mesh.rotation.y = (-yaw * Math.PI) / 2;
    mesh.scale.setScalar(mount.meters);
    mesh.castShadow = !pane;
    mesh.receiveShadow = true;
    const ground = surface === 0 || surface === 4;
    const publish = mount.prepare(
      mesh,
      () => {
        bindVoxelProgram(
          mesh,
          this.tables,
          surface === 4 ? 0 : surface === 2 ? 1 : surface,
          draw.terrain,
          !!draw.trim,
          draw.at,
          mount.sources.get(frame.id),
        );
        this.bindRanges(mesh.material as THREE.Material, ground ? 0 : surface);
      },
      pane ? 'pane' : surface === 4 ? 'plants' : 'solid',
    );
    const after = mesh.onAfterRender;
    mesh.onAfterRender = (...args) => {
      this.tables.voxelGaps.value.fill(0);
      mesh.geometry.setDrawRange(0, this.live.count * 6);
      after.call(mesh, ...args);
    };
    if (surface === 4) this.bindCasterRange(mesh);
    if (surface === 2) this.bindSprigCasters(mesh);
    return { mesh, publish };
  }
  /** Small plants receive shadows but cast none. Only ground enters a shadow map. */
  private bindCasterRange(mesh: THREE.Mesh) {
    const before = mesh.onBeforeShadow;
    mesh.onBeforeShadow = (...args) => {
      before.call(mesh, ...args);
      const ground = this.live.ends[5]! - this.live.plants;
      const geometry = mesh.geometry;
      geometry.setDrawRange(ground ? 0 : geometry.index!.count + 1, ground * 6);
    };
    const after = mesh.onAfterShadow;
    mesh.onAfterShadow = (...args) => {
      mesh.geometry.setDrawRange(0, this.live.count * 6);
      after.call(mesh, ...args);
    };
  }
  /** The far sprigs cast for the near ones between them. */
  private bindSprigCasters(mesh: THREE.Mesh) {
    const gaps = this.tables.voxelGaps.value;
    const before = mesh.onBeforeShadow;
    mesh.onBeforeShadow = (...args) => {
      before.call(mesh, ...args);
      const { ends, near, count } = this.live;
      gaps[0] = ends[17]! - near;
      gaps[1] = near;
      mesh.geometry.setDrawRange(0, (count - near) * 6);
    };
    const after = mesh.onAfterShadow;
    mesh.onAfterShadow = (...args) => {
      gaps.fill(0);
      mesh.geometry.setDrawRange(0, this.live.count * 6);
      after.call(mesh, ...args);
    };
  }
  /** Whether the eye stands so near this brick that its crowns need every sprig. */
  private nearby(camera: THREE.Camera, world: THREE.Matrix4) {
    if (!this.live.near || !(camera instanceof THREE.PerspectiveCamera)) return true;
    const table = this.sprigs.value!.image.data!.buffer as ArrayBuffer;
    const reach = new Float32Array(table, 12, 1)[0]! / this.mount.meters;
    voxelEye.setFromMatrixPosition(camera.matrixWorld);
    voxelEye.applyMatrix4(voxelInverse.copy(world).invert());
    return brickCasterBounds.distanceToPoint(voxelEye) < reach;
  }
  private bindRanges(material: THREE.Material, surface: number) {
    const before = material.onBeforeRender;
    const gaps = this.tables.voxelGaps.value;
    material.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
      before.call(material, renderer, scene, camera, geometry, object, group);
      const { shadowOnly, primary } = this.mount;
      if (shadowOnly.has(this.draw.at) || primary?.rejects(camera, object, geometry)) {
        // Three submits zero-length ranges. A disjoint index range skips the call.
        geometry.setDrawRange(geometry.index!.count + 1, 0);
        return;
      }
      const { ends, count } = this.live;
      if (surface === 3) {
        geometry.setDrawRange(ends[17]! * 6, (count - ends[17]!) * 6);
        return;
      }
      const visible =
        material.side === THREE.FrontSide ? voxelDirections(camera, object.matrixWorld) : 63;
      const base = surface === 0 ? 0 : 6;
      const first = base ? ends[base - 1]! : 0;
      const end = surface === 0 ? 6 : 18;
      const last = ends[end - 1]!;
      const { near, sprigs, trim } = this.live;
      const distant = surface === 2 && near && !this.nearby(camera, object.matrixWorld) ? near : 0;
      // Solid trim follows the packed quads, after panes.
      const solid = surface !== 0 && trim?.opaque;
      const panes = solid ? ends[18]! - last : 0;
      const skipped = voxelSkips(gaps, ends, base, end, visible, sprigs, distant, panes);
      const limit = solid ? last + count - ends[18]! : last;
      geometry.setDrawRange(first * 6, (limit - first - skipped) * 6);
    };
  }
  /** Another cover draws this page unchanged, from now on. */
  move(mount: VoxelMount, draw: VoxelDraw) {
    this.mount = mount;
    this.draw = draw;
  }
  hide() {
    for (const { mesh } of this.meshes.values()) mesh.removeFromParent();
  }
  private attached = true;
  show(attached = this.attached) {
    this.attached = attached;
    for (const [surface, { mesh }] of this.meshes)
      mesh.visible = attached && this.live.has(surface);
  }
  publish(attached: boolean) {
    const old = this.live;
    if (this.geometry) {
      this.live = this.spare;
      for (const [surface, { mesh, publish }] of this.meshes) {
        mesh.geometry = this.live.geometry;
        if (!mesh.parent) this.root.add(mesh);
        publish?.(surface === 0 || surface === 4 ? this.live.groundReach : this.live.blockReach);
        if (mesh.castShadow) publishPageCaster(mesh, this.live.casterBounds);
      }
      this.reserve = old === this.live ? undefined : old;
    } else {
      const light = old.light;
      old.light = this.spare.light;
      this.spare.light = light;
    }
    this.tables.voxelCount.value = this.live.count - (this.live.trim?.source.triangles ?? 0);
    this.tables.voxelRows.value = this.live.rows;
    this.tables.voxelLight.value = this.live.light;
    this.show(attached);
  }
  dispose() {
    this.hide();
    for (const { mesh } of this.meshes.values()) {
      (mesh.material as THREE.Material).dispose();
      mesh.customDepthMaterial?.dispose();
      mesh.customDistanceMaterial?.dispose();
    }
    this.terrain?.release();
    this.live.dispose();
    if (this.reserve !== this.live) this.reserve?.dispose();
  }
}

class VoxelArena implements VoxelPageSink {
  private readonly gl: WebGL2RenderingContext;
  private layout?: ReturnType<typeof voxelLayout>;
  /** The most trim triangles any page of this cover draws. */
  private triangles = 0;
  private readonly slots: VoxelSlot[] = [];
  private readonly draws: VoxelDraw[] = [];
  private readonly pending = new Set<VoxelSlot>();
  private readonly created = new Map<number, VoxelSlot>();
  private readonly retiring = new Set<number>();
  /** Pages the shown cover drew from the same input, by tile of this cover, with the
   * commit it drew then. Each holds its own input until publication decides. */
  private readonly kept = new Map<number, { own: VoxelSlot; compared: number }>();
  private readonly places = new Map<string, number>();
  /** The commit whose pages are being written. */
  revision = 0;
  private readonly anchors: ((shown: boolean) => void)[] = [];
  private readonly trims = new Set<VoxelTrimSource>();
  private readonly details = new Map<bigint, VoxelTrimPlacement>();
  private readonly relit = new Set<VoxelTrimPlacement>();
  private readonly visibility: number[] = [];
  private readonly hiddenAnchors = new Set<number>();
  private bytes: Uint8Array = new Uint8Array(0);
  private readonly lifetime = new AbortController();
  private disposed = false;
  uploaded = 0;
  private previousUpload = 0;
  uploadPeak = 0;
  /** Every cover that takes over pages shares one sprig table, and the last one frees it. */
  private readonly sprigs: VoxelTables['voxelSprigs'];
  private passed = false;
  get gpuBytes() {
    let bytes = this.slots.reduce((sum, slot) => sum + slot.gpuBytes, 0);
    for (const trim of this.details.values()) bytes += trim.supports.image.data!.byteLength;
    return bytes;
  }
  constructor(
    private readonly mount: VoxelMount,
    private readonly faces: readonly VoxelFace[],
    private prior?: VoxelArena,
  ) {
    this.gl = mount.renderer.getContext() as WebGL2RenderingContext;
    // Kept pages keep their layout, so every cover draws from the one already uploaded.
    this.layout = prior?.layout;
    this.sprigs = prior?.sprigs ?? { value: null };
    mount.signal.addEventListener('abort', () => this.lifetime.abort(), { once: true });
  }
  set primary(view: VoxelPrimaryView | undefined) {
    this.mount.primary = view;
  }
  trim(source: VoxelTrimSource) {
    const gl = this.gl;
    if (
      source.points.image.height > gl.getParameter(gl.MAX_TEXTURE_SIZE) ||
      Math.ceil(source.rows.length / 512) > gl.getParameter(gl.MAX_TEXTURE_SIZE)
    )
      throw new Error('Voxel trim capacity exceeded');
    this.trims.add(source);
    return new VoxelTrimPlacement(source);
  }
  private readonly detached = new Set<bigint>();
  supportChanged(changed: ReadonlyMap<bigint, boolean>) {
    for (const [id, present] of changed) {
      if (present) this.detached.delete(id);
      else this.detached.add(id);
    }
    for (const slot of this.slots) {
      if (!slot) continue;
      const attached = changed.get(slot.draw.frame.id);
      if (attached !== undefined) slot.show(attached);
    }
  }
  carriers(placement: VoxelTrimPlacement, id: number) {
    const change = placement.carrier(id);
    for (const _ of placement.source.rows[id]!.cells) {
      this.anchors.push(change);
      this.visibility.push(0);
    }
  }
  private layoutFor(capacity: number) {
    const { layout, triangles } = this;
    if (!layout || capacity > layout.capacity || triangles > layout.triangles)
      this.layout = voxelLayout(capacity, triangles);
    return this.layout!;
  }
  add(draw: VoxelDraw) {
    if (draw.trim) this.details.set(draw.frame.id, draw.trim);
    this.triangles = Math.max(this.triangles, draw.trim?.source.triangles ?? 0);
    this.draws.push(draw);
  }
  page(
    tile: number,
    memory: Uint32Array,
    words: number,
    count: number,
    fractions: number,
    ranks: number,
    faces: number,
    rows: number,
    light: number,
    shade: number,
    bytes: number,
    at: VoxelPoint,
    empty: boolean,
    ends: number,
    capacity: number,
    sprigs: Uint32Array,
  ) {
    if (this.disposed || this.gl.isContextLost()) return false;
    if (!this.sprigTable(sprigs)) return false;
    const draw = this.draws[tile] ?? {
      at,
      terrain: true,
      frame: { id: 0n, x: 0, y: 0, z: 0, yaw: 0 },
    };
    // A cover not shown yet writes a later commit into the page it has staged.
    this.unkeep(tile);
    const staged = this.created.get(tile);
    if (draw.terrain && empty) return this.vacate(tile);
    // Buried pages allocate their first texture only on exposure.
    if (draw.terrain && !count && !bytes && !staged && !this.slots[tile]) return true;
    const layout = this.layoutFor(capacity);
    // A light-only update must match the geometry it will shade.
    const prior = words ? undefined : (staged?.spare ?? this.slots[tile]?.live);
    const first = prior?.first ?? 1 + Math.ceil(rows / 64);
    const size = prior ? prior.count - (prior.trim?.source.triangles ?? 0) : count;
    const slot = this.slot(tile, draw, layout, size, first);
    // WebGL orders texture writes after prior draws on this context. Stage in
    // the spare bank even when the previous frame has not finished executing.
    slot.stage(size, first, layout);
    const bank = slot.spare;
    slot.geometry = words !== 0 || !!staged?.geometry;
    this.pending.add(slot);
    if (words && !this.geometry(bank, memory, words, count, fractions, ranks, faces, rows, ends))
      return false;
    if (bytes && bytes !== (draw.terrain ? size * 16 : 195 * 256)) return false;
    // A buried terrain page has no light to write.
    const dark = draw.terrain && !bytes;
    const order = (prior ?? bank).order;
    if (!dark && !this.lattice(bank, memory, shade || light, bytes || 4096, order)) return false;
    return this.build(tile, slot);
  }
  /** Uploads and dresses a page the shown cover cannot hand over. */
  private build(tile: number, slot: VoxelSlot) {
    return (!slot.live.textured && this.keep(tile, slot)) || this.dress(slot);
  }
  private dress(slot: VoxelSlot) {
    if (!slot.live.textured) {
      slot.live.bind(this.mount.renderer);
      this.uploaded += slot.live.gpuBytes;
    }
    slot.prepare();
    return !this.gl.isContextLost();
  }
  /** A new page whose whole GPU input the shown cover holds is not built again. Trim
   * textures belong to one cover, and a lost or released cover holds nothing. */
  private keep(tile: number, slot: VoxelSlot) {
    const shown = !slot.draw.trim && this.prior?.current() && this.prior.held(slot.draw);
    if (!shown || shown.draw.trim || !slot.spare.same(shown.live)) return false;
    this.kept.set(tile, { own: slot, compared: shown.revision });
    this.created.delete(tile);
    this.pending.delete(slot);
    return true;
  }
  /** A page that is not taken over after all is published as this cover's own. */
  private unkeep(tile: number) {
    const own = this.kept.get(tile)?.own;
    if (!own) return;
    this.kept.delete(tile);
    this.created.set(tile, own);
    this.pending.add(own);
  }
  private held(draw: VoxelDraw) {
    const tile = this.places.get(voxelPlace(draw));
    return tile === undefined ? undefined : this.slots[tile];
  }
  private take(draw: VoxelDraw) {
    const slot = this.held(draw);
    if (slot) delete this.slots[this.places.get(voxelPlace(draw))!];
    return slot;
  }
  /** Leaves the scene at once. Its textures and materials live until the caller frees them,
   * and freeing twice is freeing once. */
  retire() {
    const slots = this.slots.splice(0);
    for (const slot of slots) slot?.hide();
    return () => {
      for (const slot of slots.splice(0)) slot?.dispose();
    };
  }
  private vacate(tile: number) {
    const staged = this.created.get(tile);
    if (staged) {
      this.created.delete(tile);
      this.pending.delete(staged);
      staged.dispose();
    }
    if (this.slots[tile]) this.retiring.add(tile);
    return true;
  }
  private sprigTable(words: Uint32Array) {
    // An empty page names no table.
    if (this.sprigs.value || !words.length) return true;
    const height = Math.ceil(words.length / 256);
    const table = voxelTexture(true, height);
    table.image.data!.set(words);
    this.mount.renderer.initTexture(table);
    this.sprigs.value = table;
    this.uploaded += height * 1024;
    return !this.gl.isContextLost();
  }
  private slot(
    tile: number,
    draw: VoxelDraw,
    layout: ReturnType<typeof voxelLayout>,
    size: number,
    first: number,
  ) {
    let slot = this.created.get(tile) ?? this.slots[tile];
    if (!slot || slot.draw.at.some((v, i) => v !== draw.at[i])) {
      if (slot) this.retiring.add(tile);
      slot = new VoxelSlot(this.mount, draw, layout, size, first, this.sprigs);
      this.created.set(tile, slot);
    } else this.retiring.delete(tile);
    return slot;
  }
  private geometry(
    bank: VoxelBank,
    memory: Uint32Array,
    words: number,
    count: number,
    fractions: number,
    ranks: number,
    faces: number,
    rows: number,
    ends: number,
  ) {
    if (!this.palette(bank, memory, fractions / 4, ranks, faces / 4, rows)) return false;
    bank.range(memory, ends / 4, count, words / 4);
    // A retained palette can also contain buried faces and earlier occupants.
    bank.plants = 0;
    bank.groundReach = 0;
    bank.blockReach = bank.trim?.source.reach ?? 0;
    bank.sprigs = bank.near = 0;
    for (let q = bank.ends[17]! - 1; q >= 0; q--, bank.sprigs++) {
      const word = memory[words / 4 + 2 * q]!;
      if (word >>> 29 !== 7) break;
      if (!((word >>> 26) & 3)) bank.near++;
    }
    bank.bound();
    for (let q = 0; q < bank.ends[17]!; q++) {
      const i = words / 4 + 2 * q;
      if (memory[i]! >>> 30 === 3) continue;
      const row = memory[i + 1]! >>> 21;
      const entry = faces / 4 + 3 * row;
      if (!bank.plants && q < bank.ends[5]! && memory[entry + 1]! & 64)
        bank.plants = bank.ends[5]! - q;
      const face = this.faces[memory[entry]!]!;
      if (face.ground) bank.groundReach = Math.max(bank.groundReach, face.reach);
      else bank.blockReach = Math.max(bank.blockReach, face.reach);
    }
    if (count) {
      // Two packed quads per RGBA32UI texel after the face palette.
      const height = Math.ceil(count / 128);
      if (!this.upload(bank, bank.rows, height, bank.first)) return false;
    }
    return true;
  }
  private palette(
    bank: VoxelBank,
    memory: Uint32Array,
    fractions: number,
    ranks: number,
    faces: number,
    rows: number,
  ) {
    const table = bank.rows.image.data!;
    let first = bank.rowsValid ? bank.first : 0,
      end = bank.rowsValid ? 0 : 1 + Math.ceil(rows / 64);
    for (let i = 0; i < ranks; i++) {
      const dst = (i + 1) * 4,
        value = memory[fractions + i]!;
      if (table[dst] === value) continue;
      table[dst] = value;
      first = 0;
      end = Math.max(end, 1);
    }
    bank.sources = 0;
    for (let i = 0; i < rows; i++) {
      const src = faces + i * 3,
        dst = (64 + i) * 4;
      const { face, uv, tint, surface, rule } = voxelFaceRow(this.faces, memory, src);
      if (rule === 0 || surface === 0) bank.sources |= 1 << surface;
      const layer = face.layer ?? 0; // A pane carries tint instead of a layer.
      if (
        table[dst] === layer &&
        table[dst + 1] === uv &&
        table[dst + 2] === tint &&
        table[dst + 3] === surface
      )
        continue;
      table[dst] = layer;
      table[dst + 1] = uv;
      table[dst + 2] = tint;
      table[dst + 3] = surface;
      first = Math.min(first, 1 + (i >> 6));
      end = Math.max(end, 2 + (i >> 6));
    }
    if (end <= first) return true;
    bank.rowsValid = this.upload(bank, bank.rows, end - first, first);
    return bank.rowsValid;
  }
  private upload(bank: VoxelBank, tex: THREE.DataTexture, height: number, first: number) {
    if (!bank.textured) return true;
    this.uploaded += (height * tex.image.data!.byteLength) / tex.image.height;
    return voxelWrite(this.mount.renderer, tex, height, first);
  }
  private lattice(
    bank: VoxelBank,
    memory: Uint32Array,
    offset: number,
    length: number,
    order?: Uint32Array,
  ) {
    if (this.bytes.buffer !== memory.buffer) this.bytes = new Uint8Array(memory.buffer);
    const lattice = bank.light.image.data!;
    let first = bank.lightValid ? length : 0,
      end = bank.lightValid ? 0 : length;
    for (let i = 0; i < length; i++) {
      const src = order && i < order.length * 16 ? order[i >>> 4]! * 16 + (i & 15) : i;
      const value = this.bytes[offset + src]!;
      if (lattice[i] === value) continue;
      first = Math.min(first, i);
      end = i + 1;
      lattice[i] = value;
    }
    if (end <= first) return true;
    const start = first >> 8,
      height = Math.ceil(end / 256) - start;
    bank.lightValid = this.upload(bank, bank.light, height, start);
    return bank.lightValid;
  }
  anchor(id: number, visible: boolean) {
    this.visibility[id] = visible ? 1 : -1;
  }
  current() {
    return !this.disposed && this.mount.current() && !this.gl.isContextLost();
  }
  write(run: () => void) {
    return this.mount.uploads.write(this.lifetime.signal, run);
  }
  ready() {
    return this.current() && this.gl.getError() === this.gl.NO_ERROR;
  }
  /** The meshes of the pages that await publication, borrowed to link their programs. */
  stagedMeshes() {
    return [...this.created.values()].flatMap((slot) => slot.stagedMeshes());
  }
  /** Judges the kept pages before the shown cover gives any up. It takes only a page it still
   * draws as compared. Every other one is uploaded and dressed here, where a failure costs
   * the shown cover nothing. */
  prepare() {
    return this.mount.uploads.measure(() => {
      for (const [tile, { own, compared }] of this.kept) {
        if (this.prior!.held(own.draw)?.revision === compared) continue;
        this.unkeep(tile);
        if (!this.dress(own)) return false;
      }
      return true;
    });
  }
  /** Shows what was staged. A kept page is here only after `prepare` in the same task. */
  publish() {
    for (const [tile, { own }] of this.kept) {
      const { draw } = own;
      const slot = this.prior!.take(draw)!;
      own.dispose();
      slot.move(this.mount, draw);
      slot.show(!this.detached.has(draw.frame.id));
      this.slots[tile] = slot;
      this.places.set(voxelPlace(draw), tile);
    }
    this.kept.clear();
    if (this.prior) this.prior.passed = true;
    this.prior = undefined;
    for (const tile of this.retiring) {
      this.places.delete(voxelPlace(this.slots[tile]!.draw));
      this.slots[tile]!.dispose();
      delete this.slots[tile];
    }
    this.retiring.clear();
    for (const [tile, slot] of this.created) {
      this.slots[tile] = slot;
      this.places.set(voxelPlace(slot.draw), tile);
    }
    this.created.clear();
    this.uploadPeak = Math.max(this.uploadPeak, this.uploaded - this.previousUpload);
    this.previousUpload = this.uploaded;
    for (const slot of this.pending) {
      slot.publish(!this.detached.has(slot.draw.frame.id));
      slot.revision = this.revision;
      const trim = this.details.get(slot.draw.frame.id);
      if (trim) {
        trim.pages.set(slot.draw.at.join(), slot.live.light.image.data as Uint8Array);
        this.relit.add(trim);
      }
    }
    for (let i = 0; i < this.visibility.length; i++) {
      if (!this.visibility[i]) continue;
      const shown = this.visibility[i] === 1;
      if (this.hiddenAnchors.has(i) !== shown) continue;
      if (shown) this.hiddenAnchors.delete(i);
      else this.hiddenAnchors.add(i);
      this.anchors[i]!(shown);
    }
    for (const trim of this.relit) trim.resolve();
    this.relit.clear();
    this.pending.clear();
    this.visibility.fill(0);
  }
  cancel() {
    for (const { own } of this.kept.values()) own.dispose();
    this.kept.clear();
    this.retiring.clear();
    for (const slot of this.pending) {
      slot.spare.lightValid = false;
      slot.spare.rowsValid = false;
    }
    for (const slot of this.created.values()) slot.dispose();
    this.created.clear();
    this.pending.clear();
    this.visibility.fill(0);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort();
    this.cancel();
    for (const slot of this.slots) slot?.dispose();
    this.layout = undefined;
    this.slots.length = 0;
    this.draws.length = 0;
    if (!this.prior && !this.passed) this.sprigs.value?.dispose();
    this.places.clear();
    this.prior = undefined;
    for (const view of this.trims) view.points.dispose();
    this.trims.clear();
    for (const trim of this.details.values()) trim.supports.dispose();
    this.details.clear();
    this.anchors.length = 0;
    this.visibility.length = 0;
    this.bytes = new Uint8Array(0);
  }
}
export { VoxelArena };
export type { VoxelMount, VoxelFace };
