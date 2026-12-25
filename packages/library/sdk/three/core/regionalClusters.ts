/** One cluster instance references a range of corners and one shared pose.
 * The visible rows change by camera. Only moving drivers rewrite their poses. */
import * as THREE from 'three';
import { REGIONAL_CLUSTER_INDICES, type RegionalPropLayer } from '../../spec/regionalIndex';
import type { RegionalArchetypeModel, RegionalArchetypePart } from './regionalDraw';
import type { PropTextures } from './regionalTextures';
import { bindCluster, type ClusterTables } from './regionalClusterProgram';
import { threeAdapter } from './adapter';

export interface ClusterSurface {
  readonly layer: RegionalPropLayer;
  readonly page: PropTextures;
}
export interface ClusterSource {
  readonly model: RegionalArchetypeModel;
  readonly part: RegionalArchetypePart;
  readonly spots: readonly THREE.Matrix4[];
}
const table = (words: number[], stride = 1024) => {
  const width = Math.min(stride, Math.max(8, Math.ceil(words.length / 32) * 8));
  const height = Math.max(1, Math.ceil(words.length / (4 * width)));
  if (height > 4096) throw new Error('Regional prop buffer exceeds the texture limit');
  const data = new Float32Array(width * height * 4);
  data.set(words);
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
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
    points[points.length - 1] = surface
      ? surface.layer.layer / 255
      : (attrs.ashfoxLayer?.getX(i) ?? 0);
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
  first: number;
  end: number;
  bounds: THREE.Box3;
}
interface Pose {
  offset: number;
  model: RegionalArchetypeModel;
  part: RegionalArchetypePart;
  live?: boolean;
}

const buffers = (sources: ClusterSource[]) => {
  const points: number[] = [],
    indices: number[] = [],
    rows: number[] = [],
    poses: number[] = [];
  const spans: Span[] = [],
    moving = new Map<THREE.Matrix4, Pose[]>();
  const origins = new Map<THREE.BufferAttribute | THREE.InterleavedBufferAttribute, number>();
  const matrix = new THREE.Matrix4();
  for (const { model, part, spots } of sources) {
    const { index, attributes } = part.geometry;
    const position = attributes.position!;
    const base = origins.get(position) ?? addPoints(part, points);
    origins.set(position, base);
    const first = indices.length;
    for (let i = 0; i < index!.count; i++) indices.push(base + index!.getX(i));
    for (const spot of spots) {
      const begin = rows.length / 4;
      const offset = poses.length;
      matrix.multiplyMatrices(spot, part.matrix);
      poses.push(...matrix.elements);
      if (part.joint) {
        const parts = moving.get(spot) ?? [];
        parts.push({ offset, model, part });
        moving.set(spot, parts);
        poses.push(...matrix.elements);
      }
      for (let at = first; at < indices.length; at += REGIONAL_CLUSTER_INDICES) {
        rows.push(
          at,
          Math.min(indices.length - at, REGIONAL_CLUSTER_INDICES),
          offset / 4,
          offset / 4 + (part.joint ? 4 : 0),
        );
      }
      spans.push({
        first: begin,
        end: rows.length / 4,
        bounds: model.bounds.clone().applyMatrix4(spot),
      });
    }
  }
  const count = rows.length / 4;
  const tables: ClusterTables = {
    points: table(points),
    indices: table(indices),
    rows: table(rows),
    poses: table(poses),
    visible: { value: null },
  };
  return { tables, spans, moving, count };
};

const clusterLayout = (source: THREE.BufferGeometry) => {
  const geometry = new THREE.InstancedBufferGeometry();
  for (const [name, a] of Object.entries(source.attributes)) {
    if (name === 'skinIndex' || name === 'skinWeight') continue;
    geometry.setAttribute(
      name,
      new THREE.BufferAttribute(
        new Float32Array(REGIONAL_CLUSTER_INDICES * a.itemSize),
        a.itemSize,
      ),
    );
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

export class ClusterDraw {
  readonly holder = new THREE.Group();
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry>;
  readonly data: ReturnType<typeof buffers>;
  private uploaded = false;
  private readonly pending = new Set<number>();
  // The main camera and each shadow view keep their own compact index list.
  private readonly views = new Map<
    THREE.Camera,
    {
      texture: THREE.DataTexture;
      matrix: THREE.Matrix4;
      count: number;
      used: boolean;
    }
  >();
  private readonly matrix = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();
  private readonly box = new THREE.Box3();
  private readonly current = new THREE.Matrix4();
  private readonly previous = new THREE.Matrix4();
  private readonly page?: PropTextures;
  release?: () => void;

  constructor(sources: ClusterSource[]) {
    const { part } = sources[0]!;
    this.page = part.surface?.page;
    this.data = buffers(sources);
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
    this.mesh.onBeforeRender = (_renderer, _scene, camera) => this.select(camera);
    this.mesh.onBeforeShadow = (_renderer, _object, _camera, shadow) => this.select(shadow);
    this.holder.add(this.mesh);
  }

  bind() {
    const { mesh } = this;
    mesh.customDepthMaterial = caster(mesh.customDepthMaterial);
    mesh.customDistanceMaterial = caster(mesh.customDistanceMaterial);
    bindCluster(mesh, this.data.tables, this.page);
  }

  private select(camera: THREE.Camera) {
    const { mesh, matrix, frustum } = this;
    matrix
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(mesh.matrixWorld);
    let view = this.views.get(camera);
    if (!view) {
      view = {
        texture: table(new Array<number>(this.data.count).fill(0)),
        matrix: new THREE.Matrix4(),
        count: -1,
        used: true,
      };
      this.views.set(camera, view);
    }
    view.used = true;
    const visible = (this.data.tables.visible.value = view.texture);
    if (view.count >= 0 && view.matrix.equals(matrix)) {
      mesh.geometry.instanceCount = view.count;
      return;
    }
    view.matrix.copy(matrix);
    frustum.setFromProjectionMatrix(matrix, camera.coordinateSystem, camera.reversedDepth);
    const data = visible.image.data!;
    let count = 0,
      changed = false;
    for (const { first, end, bounds } of this.data.spans) {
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

  animate(time: number | null, eye: THREE.Vector3) {
    for (const [camera, view] of this.views) {
      if (!view.used) {
        view.texture.dispose();
        this.views.delete(camera);
      }
      view.used = false;
    }
    const poses = this.data.tables.poses;
    const data = poses.image.data!;
    let changed = false;
    for (const [spot, parts] of this.data.moving) {
      const { model } = parts[0]!;
      const live =
        time !== null && this.box.copy(model.bounds).applyMatrix4(spot).distanceToPoint(eye) <= 32;
      if (!live && parts[0]!.live === false) continue;
      if (live) model.motion!.pose(spot, time);
      for (const pose of parts) {
        const { offset, part } = pose;
        this.previous.fromArray(data, offset);
        if (live) {
          const { driver, local } = part.joint!;
          this.current.multiplyMatrices(spot, driver.matrixWorld).multiply(local);
        } else this.current.multiplyMatrices(spot, part.matrix);
        this.current.toArray(data, offset);
        (pose.live === live ? this.previous : this.current).toArray(data, offset + 16);
        pose.live = live;
        // An off-camera mesh can advance for many frames without an upload.
        if (this.uploaded && !this.pending.has(offset)) {
          this.pending.add(offset);
          poses.addUpdateRange(offset, 16);
          poses.addUpdateRange(offset + 16, 16);
        }
        changed = true;
      }
    }
    if (changed) poses.needsUpdate = true;
  }

  dispose() {
    this.release?.();
    this.holder.removeFromParent();
    this.mesh.geometry.dispose();
    for (const material of [this.mesh.material].flat()) material.dispose();
    this.mesh.customDepthMaterial?.dispose();
    this.mesh.customDistanceMaterial?.dispose();
    for (const view of this.views.values()) view.texture.dispose();
    this.views.clear();
    const { points, indices, rows, poses } = this.data.tables;
    for (const texture of [points, indices, rows, poses]) texture.dispose();
  }
}
