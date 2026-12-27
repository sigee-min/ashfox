import * as THREE from 'three';

import type { AshfoxCrowdClipMeta } from './types';

// Every frame blend and normalized skin blend lies inside the union's AABB.
// Include all bones because a visibility transition may sample a sibling.
// Restrict rows to motion clips so the linkage table never acts as a pose.
function expandCrowdMotion(
  geometry: THREE.BufferGeometry,
  words: Uint16Array,
  width: number,
  clips: Iterable<AshfoxCrowdClipMeta>,
): void {
  if (!geometry.attributes.skinIndex || !geometry.attributes.skinWeight) return;
  const box = geometry.boundingBox!;
  const bind = box.clone();
  const sample = new THREE.Box3();
  const transform = new THREE.Matrix4();
  const rows = new Set<number>();
  for (const clip of clips) {
    for (let j = 0; j < clip.frameCount; j++) rows.add(clip.startRow + j);
  }
  for (const row of rows) {
    const end = (row + 1) * width * 4;
    for (let offset = row * width * 4; offset < end; offset += 12) {
      for (let i = 0; i < 12; i++) {
        transform.elements[(i % 4) * 4 + Math.floor(i / 4)] = THREE.DataUtils.fromHalfFloat(
          words[offset + i]!,
        );
      }
      box.union(sample.copy(bind).applyMatrix4(transform));
    }
  }
  if (!box.equals(bind)) box.getBoundingSphere(geometry.boundingSphere!);
}

const CROWD_BLOCK_SIZE = 32;

class CrowdExtent {
  readonly sphere = new THREE.Sphere();
  readonly box = new THREE.Box3();

  reset(): void {
    this.box.makeEmpty();
    this.sphere.makeEmpty();
  }

  include(other: CrowdExtent): void {
    this.sphere.union(other.sphere);
    this.box.union(other.box);
  }
}

// One tree per source, shared by all its material partitions. Leaves cover
// fixed blocks including inactive slots. A prefix query reads at most one
// incomplete block, so regrowth also sees edits made while a slot was hidden.
export class CrowdBounds {
  private readonly base: number;
  private readonly tree: CrowdExtent[];
  private readonly dirty = new Set<number>();
  private readonly matrix = new THREE.Matrix4();
  private readonly scratch = new CrowdExtent();
  private readonly active = new CrowdExtent();

  constructor(
    private readonly source: THREE.InstancedMesh,
    words: Uint16Array,
    width: number,
    clips: Iterable<AshfoxCrowdClipMeta>,
  ) {
    source.geometry.computeBoundingBox();
    source.geometry.computeBoundingSphere();
    expandCrowdMotion(source.geometry, words, width, clips);
    const blocks = Math.ceil(source.instanceMatrix.count / CROWD_BLOCK_SIZE);
    this.base = 2 ** Math.ceil(Math.log2(Math.max(1, blocks)));
    this.tree = Array.from({ length: 2 * this.base }, () => new CrowdExtent());
  }

  invalidate(index: number): void {
    this.dirty.add(this.base + Math.floor(index / CROWD_BLOCK_SIZE));
  }

  private append(target: CrowdExtent, first: number, end: number): void {
    const geometry = this.source.geometry;
    for (let i = first; i < end; i++) {
      this.source.getMatrixAt(i, this.matrix);
      // Removed and individually mounted slots have no BAT extent.
      if (this.matrix.getMaxScaleOnAxis() === 0) continue;
      this.scratch.box.copy(geometry.boundingBox!).applyMatrix4(this.matrix);
      this.scratch.sphere.copy(geometry.boundingSphere!).applyMatrix4(this.matrix);
      target.include(this.scratch);
    }
  }

  private rebuild(): void {
    // Set iteration appends each parent after all dirty children at its level.
    for (const node of this.dirty) {
      const extent = this.tree[node]!;
      extent.reset();
      if (node >= this.base) {
        const first = (node - this.base) * CROWD_BLOCK_SIZE;
        this.append(
          extent,
          first,
          Math.min(first + CROWD_BLOCK_SIZE, this.source.instanceMatrix.count),
        );
      } else {
        extent.include(this.tree[node * 2]!);
        extent.include(this.tree[node * 2 + 1]!);
      }
      if (node > 1) this.dirty.add(node >> 1);
    }
    this.dirty.clear();
  }

  resolve(count: number): CrowdExtent {
    this.rebuild();
    if (count === this.source.instanceMatrix.count) return this.tree[1]!;
    this.active.reset();
    const blocks = Math.floor(count / CROWD_BLOCK_SIZE);
    let end = this.base + blocks;
    let start = this.base;
    while (end > start) {
      if (end % 2) this.active.include(this.tree[--end]!);
      end >>= 1;
      start >>= 1;
    }
    this.append(this.active, blocks * CROWD_BLOCK_SIZE, count);
    return this.active;
  }
}
