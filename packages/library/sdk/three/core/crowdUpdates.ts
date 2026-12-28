import * as THREE from 'three';
import { crowdBindingError } from '../../spec/gameManifest';
import type { AshfoxCrowdMeta } from './types';
import { threeAdapter } from './adapter';

export function validCrowdSlot(index: number, capacity: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < capacity;
}

// Three clears these ranges on upload. Keep outstanding edits sorted even across
// hidden commits, bridging the smallest gap only when the range budget fills.
const MAX_CROWD_RANGES = 64;
type CrowdRange = { start: number; count: number };

function compactCrowdRanges(ranges: CrowdRange[]): void {
  let nearest = 0;
  let gap = Infinity;
  for (let i = 1; i < ranges.length; i++) {
    const previous = ranges[i - 1]!;
    const distance = ranges[i]!.start - previous.start - previous.count;
    if (distance < gap) {
      nearest = i - 1;
      gap = distance;
    }
  }
  const first = ranges[nearest]!;
  first.count += gap + ranges[nearest + 1]!.count;
  ranges.splice(nearest + 1, 1);
}

export function queueCrowdSlot(attr: THREE.InstancedBufferAttribute, index: number): void {
  const ranges = attr.updateRanges;
  const start = index * attr.itemSize;
  const end = start + attr.itemSize;
  let i = ranges.length;
  while (i > 0 && ranges[i - 1]!.start > start) i--;
  const left = ranges[i - 1];
  const right = ranges[i];
  if (left && left.start + left.count >= start) {
    if (left.start + left.count >= end) return;
    left.count = end - left.start;
    if (right && right.start === end) {
      left.count += right.count;
      ranges.splice(i, 1);
    }
  } else if (right && right.start === end) {
    right.start = start;
    right.count += attr.itemSize;
  } else {
    ranges.splice(i, 0, { start, count: attr.itemSize });
    if (ranges.length > MAX_CROWD_RANGES) compactCrowdRanges(ranges);
  }
}

export interface CrowdSkinBinding {
  readonly clips: ReadonlyMap<string, AshfoxCrowdMeta['clips'][string]>;
  readonly words: Uint16Array;
  readonly batTex: THREE.DataTexture;
  readonly normScale: THREE.Vector3;
}

export const crowdSkins = new WeakMap<THREE.Mesh, CrowdSkinBinding>();

export function bindCrowdSkin(
  uniforms: Record<string, THREE.IUniform>,
  binding: CrowdSkinBinding,
): void {
  uniforms.uBatTex = { value: binding.batTex };
  uniforms.uBatNormalScale = { value: binding.normScale };
}

export function createCrowdBinding(
  id: string,
  crowd: AshfoxCrowdMeta,
  batWords: Uint16Array,
): CrowdSkinBinding {
  const error = crowdBindingError(crowd, id);
  if (error !== null) throw new Error(error);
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
    clips: new Map(Object.entries(crowd.clips)),
    words: batWords,
    batTex,
    normScale: crowd.normalScale
      ? new THREE.Vector3(crowd.normalScale[0], crowd.normalScale[1], crowd.normalScale[2])
      : new THREE.Vector3(1, 1, 1),
  };
}

export function crowdDrawCalls(mesh: THREE.Mesh): number {
  if (mesh instanceof THREE.InstancedMesh && !mesh.count) return 0;
  const { geometry, material } = mesh;
  const { start: offset, count } = geometry.drawRange;
  const start = Math.max(0, offset);
  const end = Math.min(
    offset + count,
    geometry.index?.count ?? geometry.attributes.position?.count ?? 0,
  );
  if (start >= end) return 0;
  if (!Array.isArray(material)) return Number(material.visible);
  let calls = 0;
  for (const group of geometry.groups) {
    if (!material[group.materialIndex ?? 0]?.visible) continue;
    if (Math.max(start, group.start) < Math.min(end, group.start + group.count)) calls++;
  }
  return calls;
}
