import * as THREE from 'three';
import { crowdClipError, GAME_WIRE_LIMITS } from '../../spec/gameManifest';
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

export function setCrowdRecord(
  attr: THREE.InstancedBufferAttribute,
  index: number,
  x: number,
  y: number,
  z: number,
  w: number,
): boolean {
  if (
    attr.getX(index) === Math.fround(x) &&
    attr.getY(index) === Math.fround(y) &&
    attr.getZ(index) === Math.fround(z) &&
    attr.getW(index) === Math.fround(w)
  )
    return false;
  attr.setXYZW(index, x, y, z, w);
  queueCrowdSlot(attr, index);
  return true;
}

export interface CrowdSkinBinding {
  readonly clips: ReadonlyMap<string, AshfoxCrowdMeta['clips'][string]>;
  readonly words: Uint16Array;
  readonly batTex: THREE.DataTexture;
  readonly timeRef: { value: number };
  readonly normScale: THREE.Vector3;
}

export function createCrowdBinding(
  id: string,
  crowd: AshfoxCrowdMeta,
  batWords: Uint16Array,
): CrowdSkinBinding {
  if (crowd.schemaVersion !== GAME_WIRE_LIMITS.crowdBatVersion)
    throw new Error(`Unsupported BAT schemaVersion for ${id}`);
  const error = crowdClipError(crowd.clips, crowd.height, id);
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
    timeRef: { value: 0 },
    normScale: crowd.normalScale
      ? new THREE.Vector3(crowd.normalScale[0], crowd.normalScale[1], crowd.normalScale[2])
      : new THREE.Vector3(1, 1, 1),
  };
}

export function crowdDrawCalls(mesh: THREE.InstancedMesh): number {
  if (!mesh.visible || !mesh.count) return 0;
  const { geometry, material } = mesh;
  const { start, count } = geometry.drawRange;
  const end = Math.min(
    start + count,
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
