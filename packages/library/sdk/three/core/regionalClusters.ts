/** One cluster instance references a range of corners and one shared pose.
 * The visible rows change by camera. Only moving drivers rewrite their poses. */
import * as THREE from 'three';
import { REGIONAL_CLUSTER_INDICES, type RegionalPropLayer } from '../../spec/regionalIndex';
import type { RegionalRelief } from './regionalRelief';
import type { PropTextures } from './regionalTextures';
import { bindCluster, type ClusterTables } from './regionalClusterProgram';
import { RegionalPoses, regionalPoses } from './post/motion';
import { casterRuns, pointSources, type CasterCut } from './regionalCasters';
import { threeAdapter } from './adapter';

interface ClusterSurface {
  readonly layer: RegionalPropLayer;
  readonly page: PropTextures;
}
export interface RegionalArchetypePart {
  held?: readonly THREE.Matrix4[];
  sample?: (values: readonly number[]) => THREE.Matrix4;
  surface?: ClusterSurface;
  cuts?: readonly CasterCut[];
  emissionTarget?: number;
  readonly joint?: { driver: THREE.Object3D; local: THREE.Matrix4 };
  readonly geometry: THREE.BufferGeometry;
  /** Replaced by the bound material when the part is first drawn. */
  material: THREE.Material;
  /** Draws the part past the reach of its relief, if it has any. */
  far?: THREE.Material;
  /** Placement of the part in its file. */
  readonly matrix: THREE.Matrix4;
  readonly castShadow: boolean;
  /** Stands behind the glass of a room that does not stand. */
  readonly backing: boolean;
}

export interface ClusterSource {
  readonly model: {
    readonly bounds: THREE.Box3;
    readonly motion?: { pose(spot: THREE.Matrix4, time: number): void };
  };
  readonly part: RegionalArchetypePart;
  readonly slots: readonly ClusterPlacement[];
}

export interface ClusterPlacement {
  readonly spot: THREE.Matrix4;
  readonly draws: ClusterRows[];
}

interface ClusterRows {
  draw: ClusterDraw;
  spot: THREE.Matrix4;
  rows: Pose[];
  joints?: Pose[];
}
const table = (words: number[], vertices = false) => {
  const stride = 1024;
  const width = Math.min(stride, Math.max(8, Math.ceil(words.length / 32) * 8));
  const height = Math.max(1, Math.ceil(words.length / (4 * width)));
  if (height > 4096) throw new Error('Regional prop buffer exceeds the texture limit');
  const data = new Float32Array(width * height * 4);
  data.set(words);
  // The fourth word of every point is a layer id. Keep it integer all the
  // way through vertex pulling, including for pages holding free-form props.
  const bits = new Uint32Array(data.buffer);
  if (vertices) for (let i = 3; i < words.length; i += 36) bits[i] = words[i]!;
  const tex = vertices
    ? new THREE.DataTexture(bits, width, height, THREE.RGBAIntegerFormat, THREE.UnsignedIntType)
    : new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  tex.needsUpdate = true;
  return tex;
};

const addPoints = (part: RegionalArchetypePart, points: number[]) => {
  const { geometry, material, surface } = part;
  const attrs = geometry.attributes;
  const start = points.length / 36;
  const pbr = material instanceof THREE.MeshStandardMaterial ? material : undefined;
  const glow = pbr?.emissive ?? new THREE.Color(0);
  const sx = surface ? surface.layer.width / surface.page.size : 1;
  const sy = surface ? surface.layer.height / surface.page.size : 1;
  const copy = (name: string, i: number, missing: number) => {
    const a = attrs[name];
    for (let j = 0; j < 4; j++) points.push(a && a.itemSize > j ? a.getComponent(i, j) : missing);
  };
  for (let i = 0; i < attrs.position!.count; i++) {
    copy('position', i, 0);
    points[points.length - 1] = surface ? surface.layer.layer : (attrs.ashfoxLayer?.array[i] ?? 0);
    copy('normal', i, pbr?.roughness ?? 1);
    copy('tangent', i, 0);
    points.push(
      attrs.uv!.getX(i) * sx,
      attrs.uv!.getY(i) * sy,
      attrs.uv1?.getX(i) ?? 0,
      attrs.uv1?.getY(i) ?? 0,
    );
    copy('color', i, 1);
    if (surface && pbr) {
      points[points.length - 4]! *= pbr.color.r;
      points[points.length - 3]! *= pbr.color.g;
      points[points.length - 2]! *= pbr.color.b;
    }
    copy('_sky_edge', i, 1);
    copy('_light_st', i, 0);
    copy('_pom_bounds', i, 0);
    points.push(glow.r, glow.g, glow.b, pbr?.metalness ?? 1);
  }
  return start;
};

interface Span {
  hidden?: boolean;
  source?: string;
  first: number;
  end: number;
  bounds: THREE.Box3;
  near: boolean;
}
interface Pose extends Pick<ClusterSource, 'model' | 'part'> {
  offset: number;
  spans: Span[];
}

function addSpans(
  rows: number[],
  spans: Span[],
  part: RegionalArchetypePart,
  box: THREE.Box3,
  spot: THREE.Matrix4,
  offset: number,
  first: number,
) {
  const bounds = box.clone().applyMatrix4(spot);
  for (const run of casterRuns(part.geometry, part.cuts, spot)) {
    const begin = rows.length / 4;
    for (let at = first + run.first; at < first + run.end; at += REGIONAL_CLUSTER_INDICES) {
      rows.push(
        at,
        Math.min(first + run.end - at, REGIONAL_CLUSTER_INDICES),
        offset / 4,
        part.joint ? offset / 16 : -1,
      );
    }
    spans.push({
      first: begin,
      near: true,
      end: rows.length / 4,
      bounds,
      source: run.source,
    });
  }
}

const buffers = (draw: ClusterDraw, sources: ClusterSource[]) => {
  const points: number[] = [],
    indices: number[] = [],
    rows: number[] = [],
    poses: number[] = [];
  // Reserve contiguous slots for the joints without changing draw order.
  const joints = sources.reduce((n, s) => n + (s.part.joint ? s.slots.length : 0), 0);
  poses.length = joints * 16;
  let nextJoint = 0;
  const spans: Span[] = [],
    moving = new Set<ClusterRows>();
  const origins = new Map<THREE.BufferAttribute | THREE.InterleavedBufferAttribute, number>();
  const matrix = new THREE.Matrix4();
  for (const { model, part, slots } of sources) {
    const { index, attributes } = part.geometry;
    const position = attributes.position!;
    const base = origins.get(position) ?? addPoints(part, points);
    origins.set(position, base);
    const first = indices.length;
    for (let i = 0; i < index!.count; i++) indices.push(base + index!.getX(i));
    for (const { spot, draws } of slots) {
      const offset = part.joint ? nextJoint++ * 16 : poses.length;
      matrix.multiplyMatrices(spot, part.matrix);
      matrix.toArray(poses, offset);
      const before = spans.length;
      addSpans(rows, spans, part, model.bounds, spot, offset, first);
      const pose = { offset, model, part, spans: spans.slice(before) };
      let entry = draws.at(-1);
      if (entry?.draw !== draw) draws.push((entry = { draw, spot, rows: [] }));
      entry.rows.push(pose);
      if (part.joint) {
        (entry.joints ??= []).push(pose);
        moving.add(entry);
      }
    }
  }
  const count = rows.length / 4;
  const tables: ClusterTables = {
    poseCount: poses.length / 16,
    points: table(points, true),
    indices: table(indices),
    rows: table(rows),
    poses: table(poses),
    visible: { value: null },
  };
  const history = joints
    ? new RegionalPoses((tables.poses.image.data as Float32Array).subarray(0, joints * 16))
    : undefined;
  return { tables, spans, moving, count, history };
};

const clusterLayout = (source: THREE.BufferGeometry) => {
  const geometry = new THREE.InstancedBufferGeometry();
  for (const [name, a] of Object.entries(source.attributes)) {
    if (name === 'skinIndex' || name === 'skinWeight') continue;
    const Typed = a.array.constructor as new (length: number) => THREE.TypedArray;
    const attribute = new THREE.BufferAttribute(
      new Typed(REGIONAL_CLUSTER_INDICES * a.itemSize),
      a.itemSize,
      a.normalized,
    );
    if ('gpuType' in a) attribute.gpuType = a.gpuType;
    geometry.setAttribute(name, attribute);
  }
  return geometry;
};

const caster = (material: THREE.Material | undefined) => {
  if (!material) return;
  const copy = material.clone();
  const hooks = threeAdapter().materialHooks;
  hooks.install(copy, hooks.read(material));
  return copy;
};

interface ClusterView {
  source?: string;
  texture: THREE.DataTexture;
  matrix: THREE.Matrix4;
  count: number;
  used: boolean;
}
export class ClusterDraw {
  readonly holder = new THREE.Group();
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry>;
  private readonly data: ReturnType<typeof buffers>;
  private uploaded = false;
  private readonly pending = new Set<number>();
  // The main camera and each shadow view keep their own compact index list.
  private readonly views = [
    new Map<THREE.Camera, ClusterView>(),
    new Map<THREE.Camera, ClusterView>(),
  ];
  private far?: THREE.Mesh<THREE.InstancedBufferGeometry>;
  private readonly matrix = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();
  private readonly box = new THREE.Box3();
  private readonly current = new THREE.Matrix4();
  private readonly page?: PropTextures;

  constructor(sources: ClusterSource[]) {
    const { part } = sources[0]!;
    this.page = part.surface?.page;
    this.data = buffers(this, sources);
    this.data.tables.poses.onUpdate = () => {
      this.uploaded = true;
      this.pending.clear();
    };
    const geometry = clusterLayout(part.geometry);
    geometry.instanceCount = this.data.count;
    geometry.boundingBox = new THREE.Box3();
    for (const span of this.data.spans) geometry.boundingBox.union(span.bounds);
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    const material = part.material.clone();
    if (this.page && material instanceof THREE.MeshStandardMaterial) {
      material.map =
        material.normalMap =
        material.emissiveMap =
        material.roughnessMap =
        material.metalnessMap =
        material.aoMap =
          null;
      material.emissive.set(0);
      material.color.set(0xffffff);
      if (sources.some((s) => s.part.geometry.hasAttribute('tangent')))
        material.defines = { ...material.defines, USE_TANGENT: 1 };
    }
    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.name = 'regional props';
    this.holder.add(this.mesh);
  }

  /** A placement keeps its row and pose offsets across visibility and edit changes. */
  place(entry: ClusterRows, shown: boolean) {
    const { spot, rows, joints } = entry;
    const { tables, moving } = this.data;
    const poses = tables.poses;
    if (joints) moving[shown ? 'add' : 'delete'](entry);
    for (const { model, part, offset, spans } of rows) {
      for (const span of spans) span.hidden = !shown;
      if (!shown) continue;
      const bounds = spans[0]!.bounds.copy(model.bounds).applyMatrix4(spot);
      this.mesh.geometry.boundingBox!.union(bounds);
      this.mesh.geometry.boundingBox!.getBoundingSphere(this.mesh.geometry.boundingSphere!);
      this.current.multiplyMatrices(spot, part.matrix).toArray(poses.image.data!, offset);
      this.changedPose(offset);
      poses.needsUpdate = true;
    }
    for (const views of this.views) for (const view of views.values()) view.count = -1;
  }

  private changedPose(offset: number) {
    if (!this.uploaded || this.pending.has(offset)) return;
    this.pending.add(offset);
    this.data.tables.poses.addUpdateRange(offset, 16);
  }

  split(material: THREE.Material) {
    this.far = new THREE.Mesh(this.mesh.geometry, material);
    this.far.name = this.mesh.name;
    this.holder.add(this.far);
    return this.far;
  }

  reach(relief: RegionalRelief, world: THREE.Matrix4) {
    if (!this.far) return;
    let changed = false;
    let reached = 0;
    for (const span of this.data.spans) {
      const near = relief.near(this.box.copy(span.bounds).applyMatrix4(world));
      if (near) reached++;
      if (span.near === near) continue;
      span.near = near;
      changed = true;
    }
    this.mesh.visible = reached > 0;
    this.far.visible = reached < this.data.spans.length;
    if (changed) for (const views of this.views) for (const view of views.values()) view.count = -1;
  }

  bind(mesh: THREE.Mesh) {
    if (this.data.history) regionalPoses.set(mesh, this.data.history);
    const near = mesh === this.mesh;
    mesh.onBeforeRender = (_renderer, _scene, camera) => this.select(camera, near);
    mesh.onBeforeShadow = (_renderer, _object, _camera, shadow) => this.select(shadow, near);
    mesh.customDepthMaterial = caster(mesh.customDepthMaterial);
    mesh.customDistanceMaterial = caster(mesh.customDistanceMaterial);
    bindCluster(mesh, this.data.tables, this.page);
  }

  private select(camera: THREE.Camera, near: boolean) {
    const { mesh, matrix, frustum } = this;
    const views = this.views[near ? 0 : 1]!;
    matrix
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(mesh.matrixWorld);
    let view = views.get(camera);
    if (!view) {
      view = {
        texture: table(new Array<number>(this.data.count).fill(0)),
        matrix: new THREE.Matrix4(),
        count: -1,
        used: true,
      };
      views.set(camera, view);
    }
    view.used = true;
    const visible = (this.data.tables.visible.value = view.texture);
    const source = pointSources.get(camera);
    if (view.count >= 0 && view.source === source && view.matrix.equals(matrix)) {
      mesh.geometry.instanceCount = view.count;
      return;
    }
    view.source = source;
    view.matrix.copy(matrix);
    frustum.setFromProjectionMatrix(matrix, camera.coordinateSystem, camera.reversedDepth);
    const data = visible.image.data!;
    let count = 0,
      changed = false;
    for (const { first, end, bounds, near: reached, source: owner, hidden } of this.data.spans) {
      if (hidden) continue;
      if (owner && owner === source) continue;
      if (near !== reached) continue;
      if (!frustum.intersectsBox(bounds)) continue;
      for (let i = first; i < end; i++) {
        if (data[count] !== i) {
          data[count] = i;
          changed = true;
        }
        count++;
      }
    }
    view.count = mesh.geometry.instanceCount = count;
    if (changed) visible.needsUpdate = true;
  }

  private pruneViews() {
    for (const views of this.views)
      for (const [camera, view] of views) {
        if (!view.used) {
          view.texture.dispose();
          views.delete(camera);
        }
        view.used = false;
      }
  }

  animate(time: number | null, eye: THREE.Vector3) {
    this.pruneViews();
    const poses = this.data.tables.poses;
    const data = poses.image.data!;
    let changed = false;
    for (const { spot, joints } of this.data.moving) {
      const parts = joints!;
      const { model } = parts[0]!;
      const live =
        time !== null && this.box.copy(model.bounds).applyMatrix4(spot).distanceToPoint(eye) <= 32;
      if (!live && !this.data.history!.live[parts[0]!.offset / 16]) continue;
      if (live) model.motion!.pose(spot, time);
      for (const pose of parts) {
        const { offset, part } = pose;
        this.data.history!.update(offset / 16, live);
        if (live) {
          const { driver, local } = part.joint!;
          this.current.multiplyMatrices(spot, driver.matrixWorld).multiply(local);
        } else this.current.multiplyMatrices(spot, part.matrix);
        this.current.toArray(data, offset);
        // An off-camera mesh can advance for many frames without an upload.
        this.changedPose(offset);
        changed = true;
      }
    }
    if (changed) poses.needsUpdate = true;
  }

  dispose() {
    this.data.history?.dispose();
    this.holder.removeFromParent();
    this.mesh.geometry.dispose();
    for (const mesh of [this.mesh, this.far]) {
      if (!mesh) continue;
      for (const material of [mesh.material].flat()) material.dispose();
      mesh.customDepthMaterial?.dispose();
      mesh.customDistanceMaterial?.dispose();
    }
    for (const views of this.views) for (const view of views.values()) view.texture.dispose();
    const { points, indices, rows, poses } = this.data.tables;
    for (const texture of [points, indices, rows, poses]) texture.dispose();
  }
}
