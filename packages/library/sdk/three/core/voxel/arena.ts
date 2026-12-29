import * as THREE from 'three';
import type { VoxelPrimaryView } from './visibility';
import { publishPageCaster } from '../shadowCasters';
import type { RegionalLight } from '../../../spec/regionalIndex';
import { VoxelTrimPlacement, type VoxelTrimSource } from './trim';

import { bindVoxelProgram, type VoxelTables } from './program';
import type { VoxelPageSink, VoxelPoint } from './runtime';

interface VoxelFace {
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
  primary?: VoxelPrimaryView;
  shadowOnly: ReadonlySet<VoxelPoint>;
  renderer: THREE.WebGLRenderer;
  root: THREE.Object3D;
  sources: ReadonlyMap<bigint, { id: string; lights: readonly RegionalLight[] }>;
  meters: number;
  /** Rechecks residency, permission and the occupant snapshot at publication. */
  current(): boolean;
  material(terrain: boolean, pane: boolean): THREE.Material;
  layers(name: 'terrain' | 'archetype', indices: readonly number[]): Promise<void>;
  prepare(mesh: THREE.Mesh, bind: () => void): void;
  terrain(at: VoxelPoint): { group: THREE.Group; release(): void };
}
function voxelTexture(renderer: THREE.WebGLRenderer, table: boolean, height: number) {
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
  renderer.initTexture(tex);
  return tex;
}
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

function voxelLayout(capacity: number, draws: readonly VoxelDraw[]) {
  let triangles = 0;
  for (const { trim } of draws) {
    if (!trim) continue;
    triangles = Math.max(triangles, trim.source.triangles);
  }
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
  has(surface: number) {
    if (surface === 0) return this.ends[5]! > 0;
    if (surface === 3) return this.ends[18]! > this.ends[17]! || !!this.trim?.panes;
    // Both block spans sample the same array. A mask only costs a discard
    // on pages that contain cutouts, never an extra draw on a structure.
    if (this.ends[17]! > this.ends[11]!) return surface === 2;
    return surface === 1 && (this.ends[11]! > this.ends[5]! || !!this.trim?.opaque);
  }
  readonly rows: THREE.DataTexture;
  light: THREE.DataTexture;
  fence: WebGLSync | null = null;
  rowsValid = false;
  lightValid = true;
  constructor(
    renderer: THREE.WebGLRenderer,
    count: number,
    readonly first: number,
    private readonly terrain: boolean,
    layout: ReturnType<typeof voxelLayout>,
    readonly trim?: VoxelTrimPlacement,
  ) {
    Object.assign(this.geometry.attributes, layout.attributes);
    this.geometry.setIndex(layout.index);
    this.geometry.boundingBox = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(16, 16, 16));
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(8, 8, 8), 8 * Math.sqrt(3));
    if (trim) {
      this.geometry.boundingBox.union(trim.source.bounds);
      this.geometry.boundingBox.getBoundingSphere(this.geometry.boundingSphere);
    }
    this.geometry.setDrawRange(0, 0);
    this.rows = voxelTexture(renderer, true, first + Math.max(1, Math.ceil(count / 128)));
    this.rows.image.data![1] = first;
    this.light = voxelTexture(renderer, false, terrain ? Math.max(1, Math.ceil(count / 16)) : 195);
    if (terrain)
      for (const name of ['_sky_edge', '_light_st'])
        this.geometry.setAttribute(name, layout.lighting);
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
  free(gl: WebGL2RenderingContext) {
    if (!this.fence) return true;
    const status = gl.clientWaitSync(this.fence, 0, 0);
    if (status !== gl.ALREADY_SIGNALED && status !== gl.CONDITION_SATISFIED) return false;
    gl.deleteSync(this.fence);
    this.fence = null;
    return true;
  }
  dispose(gl: WebGL2RenderingContext) {
    if (this.fence) gl.deleteSync(this.fence);
    this.geometry.dispose();
    this.rows.dispose();
    this.light.dispose();
  }
}
// A page replacement changes the brick. Authored trim extending beyond it is
// published separately by the exact carrier row that changed.
const brickCasterBounds = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(16, 16, 16));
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
class VoxelSlot {
  readonly meshes = new Map<number, THREE.Mesh>();
  readonly tables: VoxelTables;
  live: VoxelBank;
  private reserve?: VoxelBank;
  get gpuBytes() {
    return (
      this.live.gpuBytes + (this.reserve && this.reserve !== this.live ? this.reserve.gpuBytes : 0)
    );
  }
  get spare() {
    return this.reserve!;
  }
  stage(
    gl: WebGL2RenderingContext,
    count: number,
    first: number,
    layout: ReturnType<typeof voxelLayout>,
  ) {
    const bank = this.reserve;
    if (bank) {
      if (!bank.free(gl)) return false;
      if (
        bank.first === first &&
        bank.rows.image.height === first + Math.max(1, Math.ceil(count / 128)) &&
        (!this.draw.terrain || bank.light.image.height === Math.max(1, Math.ceil(count / 16)))
      )
        return true;
      bank.dispose(gl);
    }
    this.reserve = new VoxelBank(
      this.mount.renderer,
      count,
      first,
      this.draw.terrain,
      layout,
      this.draw.trim,
    );
    return true;
  }
  geometry = false;
  private readonly terrain?: ReturnType<VoxelMount['terrain']>;
  private get root() {
    return this.terrain?.group ?? this.mount.root;
  }
  constructor(
    private readonly mount: VoxelMount,
    readonly draw: VoxelDraw,
    layout: ReturnType<typeof voxelLayout>,
    count: number,
    first: number,
  ) {
    this.live = new VoxelBank(mount.renderer, count, first, draw.terrain, layout, draw.trim);
    this.reserve = this.live;
    this.tables = {
      voxelCount: { value: 0 },
      voxelGaps: { value: new Int32Array(14) },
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
        const solid = this.meshes.get(this.live.has(2) ? 2 : 1);
        if (solid && !bounds.isEmpty()) publishPageCaster(solid, bounds);
      };
    if (draw.terrain) this.terrain = mount.terrain(draw.at);
  }
  prepare() {
    if (!this.geometry) return;
    for (let surface = 0; surface < 4; surface++)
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
    const mesh = new THREE.Mesh(this.live.geometry, mount.material(surface === 0, pane));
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
    mount.prepare(mesh, () =>
      bindVoxelProgram(
        mesh,
        this.tables,
        surface === 2 ? 1 : surface,
        draw.terrain,
        !!draw.trim,
        draw.at,
        mount.sources.get(frame.id),
      ),
    );
    this.bindRanges(mesh, surface);
    return mesh;
  }
  private bindRanges(mesh: THREE.Mesh, surface: number) {
    const material = mesh.material as THREE.Material;
    const before = material.onBeforeRender;
    const shadowOnly = this.draw.terrain && this.mount.shadowOnly.has(this.draw.at);
    const gaps = this.tables.voxelGaps.value;
    material.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
      before.call(material, renderer, scene, camera, geometry, object, group);
      if (shadowOnly || this.mount.primary?.rejects(camera, object, geometry)) {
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
      let limit = last,
        skipped = 0,
        cursor = 0;
      for (let i = base; i < end; i++) {
        const start = i ? ends[i - 1]! : 0;
        const length = ends[i]! - start;
        if (!length || visible & (1 << (i % 6))) continue;
        gaps[cursor++] = start;
        gaps[cursor++] = length;
        skipped += length;
      }
      // Solid trim follows the packed quads, after panes.
      if (surface !== 0 && this.live.trim?.opaque) {
        gaps[cursor++] = last;
        gaps[cursor] = ends[18]! - last;
        limit += count - ends[18]!;
      }
      geometry.setDrawRange(first * 6, (limit - first - skipped) * 6);
    };
    const after = mesh.onAfterRender;
    mesh.onAfterRender = (...args) => {
      gaps.fill(0);
      mesh.geometry.setDrawRange(0, this.live.count * 6);
      after.call(mesh, ...args);
    };
  }
  private show() {
    for (const [surface, mesh] of this.meshes) mesh.visible = this.live.has(surface);
  }
  publish() {
    const old = this.live;
    if (this.geometry) {
      this.live = this.spare;
      for (const mesh of this.meshes.values())
        if (mesh.castShadow) publishPageCaster(mesh, brickCasterBounds);
      this.reserve = old === this.live ? undefined : old;
    } else {
      const light = old.light;
      old.light = this.spare.light;
      this.spare.light = light;
      this.spare.fence = old.fence;
      old.fence = null;
    }
    this.tables.voxelCount.value = this.live.count - (this.live.trim?.source.triangles ?? 0);
    this.tables.voxelRows.value = this.live.rows;
    this.tables.voxelLight.value = this.live.light;
    this.show();
    for (const mesh of this.meshes.values()) {
      mesh.geometry = this.live.geometry;
      if (!mesh.parent) this.root.add(mesh);
    }
  }
  dispose(gl: WebGL2RenderingContext) {
    for (const mesh of this.meshes.values()) {
      mesh.removeFromParent();
      (mesh.material as THREE.Material).dispose();
      mesh.customDepthMaterial?.dispose();
      mesh.customDistanceMaterial?.dispose();
    }
    this.terrain?.release();
    this.live.dispose(gl);
    if (this.reserve !== this.live) this.reserve?.dispose(gl);
  }
}

class VoxelArena implements VoxelPageSink {
  private readonly gl: WebGL2RenderingContext;
  private layout?: ReturnType<typeof voxelLayout>;
  private readonly slots: VoxelSlot[] = [];
  private readonly draws: VoxelDraw[] = [];
  private readonly pending: VoxelSlot[] = [];
  private readonly created = new Set<number>();
  private readonly retiring = new Set<number>();
  private readonly retired = new Set<VoxelSlot>();
  private count = 0;
  private readonly anchors: ((shown: boolean) => void)[] = [];
  private readonly trims = new Set<VoxelTrimSource>();
  private readonly details = new Map<bigint, VoxelTrimPlacement>();
  private readonly relit = new Set<VoxelTrimPlacement>();
  private readonly visibility: number[] = [];
  private bytes: Uint8Array = new Uint8Array(0);
  private disposed = false;
  private initial = true;
  uploaded = 0;
  private previousUpload = 0;
  uploadPeak = 0;
  get gpuBytes() {
    let bytes = this.slots.reduce((sum, slot) => sum + slot.gpuBytes, 0);
    for (const slot of this.retired) bytes += slot.gpuBytes;
    for (const trim of this.details.values()) bytes += trim.supports.image.data!.byteLength;
    return bytes;
  }
  constructor(
    private readonly mount: VoxelMount,
    private readonly faces: readonly VoxelFace[],
  ) {
    this.gl = mount.renderer.getContext() as WebGL2RenderingContext;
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
  carriers(placement: VoxelTrimPlacement, id: number) {
    const change = placement.carrier(id);
    for (const _ of placement.source.rows[id]!.cells) {
      this.anchors.push(change);
      this.visibility.push(0);
    }
  }
  private layoutFor(capacity: number) {
    if (!this.layout || capacity > this.layout.capacity)
      this.layout = voxelLayout(capacity, this.draws);
    return this.layout;
  }
  add(draw: VoxelDraw) {
    if (draw.trim) this.details.set(draw.frame.id, draw.trim);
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
  ) {
    if (this.disposed || this.gl.isContextLost()) return false;
    const draw = this.draws[tile] ?? {
      at,
      terrain: true,
      frame: { id: 0n, x: 0, y: 0, z: 0, yaw: 0 },
    };
    if (draw.terrain && empty) {
      if (this.slots[tile]) this.retiring.add(tile);
      return true;
    }
    // Buried pages allocate their first texture only on exposure.
    if (draw.terrain && !count && !bytes && !this.slots[tile]) return true;
    const layout = this.layoutFor(capacity);
    // A light-only update must match the geometry it will shade.
    const prior = words ? undefined : this.slots[tile]?.live;
    const first = prior?.first ?? 1 + Math.ceil(rows / 64);
    const size = prior ? prior.count - (prior.trim?.source.triangles ?? 0) : count;
    if (!this.slots[tile]) this.created.add(tile);
    const slot = (this.slots[tile] ??= new VoxelSlot(this.mount, draw, layout, size, first));
    if (!slot.stage(this.gl, size, first, layout)) return false;
    const bank = slot.spare;
    slot.geometry = words !== 0;
    this.pending[this.count++] = slot;
    if (
      slot.geometry &&
      !this.geometry(bank, memory, words, count, fractions, ranks, faces, rows, ends)
    )
      return false;
    slot.prepare();
    if (bytes && bytes !== (draw.terrain ? size * 16 : 195 * 256)) return false;
    if (draw.terrain && !bytes) return true;
    return this.lattice(bank, memory, shade || light, bytes || 4096, (prior ?? bank).order);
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
    if (count) {
      // Two packed quads per RGBA32UI texel after the face palette.
      const height = Math.ceil(count / 128);
      if (!voxelWrite(this.mount.renderer, bank.rows, height, bank.first)) return false;
      this.uploaded += height * 1024;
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
      const face = this.faces[memory[src]!]!;
      const tint = face.tint ?? 0xffffff;
      const packed = memory[src + 1]!,
        uv = face.uv[packed & 1]! | (packed & 128),
        rule = memory[src + 2]!;
      const surface = rule > 1 ? 3 : face.ground ? 0 : 1;
      if (rule === 0) bank.sources |= 1 << surface;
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
    this.uploaded += (end - first) * 64 * 16;
    bank.rowsValid = voxelWrite(this.mount.renderer, bank.rows, end - first, first);
    return bank.rowsValid;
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
    this.uploaded += height * 256;
    bank.lightValid = voxelWrite(this.mount.renderer, bank.light, height, start);
    return bank.lightValid;
  }
  anchor(id: number, visible: boolean) {
    this.visibility[id] = visible ? 1 : -1;
  }
  current() {
    return !this.disposed && this.mount.current() && !this.gl.isContextLost();
  }
  ready() {
    const gl = this.gl;
    if (!this.current() || gl.getError() !== gl.NO_ERROR) return false;
    if (this.initial) return true;
    const fence = (slot: VoxelSlot) => {
      if (slot.live === slot.spare) return true;
      slot.live.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      return !!slot.live.fence;
    };
    for (let i = 0; i < this.count; i++) if (!fence(this.pending[i]!)) return false;
    for (const tile of this.retiring) if (!fence(this.slots[tile]!)) return false;
    if (this.count || this.retiring.size) gl.flush();
    return true;
  }
  private readonly collect = () => {
    if (this.disposed) return;
    for (const slot of this.retired)
      if (slot.live.free(this.gl)) {
        this.retired.delete(slot);
        slot.dispose(this.gl);
      }
    if (this.retired.size) requestAnimationFrame(this.collect);
  };
  publish() {
    const start = this.retired.size === 0;
    for (const tile of this.retiring) {
      const slot = this.slots[tile]!;
      for (const mesh of slot.meshes.values()) mesh.removeFromParent();
      this.retired.add(slot);
      delete this.slots[tile];
    }
    if (start && this.retired.size) this.collect();
    this.retiring.clear();
    this.created.clear();
    this.uploadPeak = Math.max(this.uploadPeak, this.uploaded - this.previousUpload);
    this.previousUpload = this.uploaded;
    for (let i = 0; i < this.count; i++) {
      const slot = this.pending[i]!;
      slot.publish();
      const trim = this.details.get(slot.draw.frame.id);
      if (trim) {
        trim.pages.set(slot.draw.at.join(), slot.live.light.image.data as Uint8Array);
        this.relit.add(trim);
      }
    }
    for (let i = 0; i < this.visibility.length; i++) {
      if (!this.visibility[i]) continue;
      this.anchors[i]!(this.visibility[i] === 1);
    }
    for (const trim of this.relit) trim.resolve();
    this.relit.clear();
    this.count = 0;
    this.visibility.fill(0);
    this.initial = false;
  }
  cancel() {
    for (const tile of this.retiring) {
      const bank = this.slots[tile]!.live;
      if (bank.fence) this.gl.deleteSync(bank.fence);
      bank.fence = null;
    }
    this.retiring.clear();
    for (let i = 0; i < this.count; i++) {
      const slot = this.pending[i]!;
      slot.spare.lightValid = false;
      slot.spare.rowsValid = false;
      const old = slot.live;
      if (old.fence) this.gl.deleteSync(old.fence);
      old.fence = null;
    }
    for (const tile of this.created) {
      this.slots[tile]?.dispose(this.gl);
      delete this.slots[tile];
    }
    this.created.clear();
    this.count = 0;
    this.visibility.fill(0);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    for (const slot of this.slots) slot?.dispose(this.gl);
    for (const slot of this.retired) slot.dispose(this.gl);
    this.retired.clear();
    this.layout = undefined;
    this.slots.length = 0;
    this.draws.length = 0;
    this.pending.length = 0;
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
