/** Join final GLB element runs to the same placement-qualified ids used by regionalFixtures. */
import * as THREE from 'three';
import type {
  RegionalArchetype,
  RegionalPlacement,
  RegionalTarget,
} from '../../spec/regionalIndex';
import type { ThreePointShadowCaster } from './adapter';

export type CasterCut = { first: number; end: number; target: number };
export const owners = new WeakMap<
  THREE.Matrix4,
  Map<number, { id: string; room?: string; off: boolean }>
>();
export const pointSources = new WeakMap<THREE.Camera, string>();

export function casterSpot(spot: THREE.Matrix4, design: RegionalArchetype, at: RegionalPlacement) {
  for (const light of design.lights ?? []) {
    for (const member of light.members) {
      let claimed = owners.get(spot);
      if (!claimed) owners.set(spot, (claimed = new Map()));
      claimed.set(member.target, {
        id: at.id + '/' + light.id,
        room: light.room,
        off: false,
      });
    }
  }
  return spot;
}

// A joint partition retains element order within each driver. Translate the exported
// offsets before replacing them by vertex indices, which can be shared across owners.
export function casterRanges(
  targets: readonly RegionalTarget[] | undefined,
  inside: boolean,
  mesh: number,
  primitive: number,
  field: 'exclude' | 'faces' = 'exclude',
  fragment?: string,
) {
  if (!targets) return;
  const ranges: CasterCut[] = [];
  for (const [target, t] of targets.entries()) {
    if (t.fragment !== fragment || t.role !== (inside ? 'interior' : 'exterior')) continue;
    for (const [m, p, first, count] of t[field]) {
      if (m === mesh && p === primitive) ranges.push({ first, end: first + count, target });
    }
  }
  if (ranges.length) return ranges.sort((a, b) => a.first - b.first);
}

export function partitionCuts(ranges: readonly CasterCut[] | undefined, elements: number[]) {
  if (!ranges) return;
  const local: CasterCut[] = [];
  let i = 0;
  for (const range of ranges) {
    while (i < elements.length && elements[i]! < range.first) i++;
    const first = i;
    while (i < elements.length && elements[i]! < range.end) i++;
    if (i > first) local.push({ first, end: i, target: range.target });
  }
  if (local.length) return local;
}

export function* casterRuns(
  geometry: THREE.BufferGeometry,
  cuts: readonly CasterCut[] | undefined,
  spot: THREE.Matrix4,
) {
  let first = 0;
  const targets = owners.get(spot);
  if (targets)
    for (const cut of cuts ?? []) {
      const source = targets.get(cut.target)?.id;
      if (!source) continue;
      if (first < cut.first) yield { first, end: cut.first };
      yield { first: cut.first, end: cut.end, source };
      first = cut.end;
    }
  const end = geometry.index!.count;
  if (first < end) yield { first, end };
}

// Mesh optimization may interleave the bars of many lights across one wall.
// Group their ranges once in a shadow index shared by every instance and source.
type Layout = { geometry: THREE.BufferGeometry; cuts: readonly CasterCut[] };
const layouts = new WeakMap<readonly CasterCut[], Layout>();
function shadowLayout(original: THREE.BufferGeometry, cuts: readonly CasterCut[]): Layout {
  if (cuts.length === 1) return { geometry: original, cuts };
  const cached = layouts.get(cuts);
  if (cached) return cached;
  const geometry = new THREE.BufferGeometry();
  for (const [name, attr] of Object.entries(original.attributes)) geometry.setAttribute(name, attr);
  const index = original.index!;
  const sorted = index.clone();
  let next = 0;
  const append = (first: number, end: number) => {
    sorted.array.set(index.array.subarray(first, end), next);
    next += end - first;
  };
  const grouped = [...cuts]
    .sort((a, b) => a.target - b.target)
    .map((cut) => {
      const first = next;
      append(cut.first, cut.end);
      return { first, end: next, target: cut.target };
    });
  let start = 0;
  for (const cut of cuts) {
    append(start, cut.first);
    start = cut.end;
  }
  append(start, index.count);
  geometry.setIndex(sorted);
  original.addEventListener('dispose', () => geometry.dispose());
  const layout = { geometry, cuts: grouped };
  layouts.set(cuts, layout);
  return layout;
}

type Draw = { start: number; count: number };
type Instances = Map<number, Draw[]>;
const masks = new WeakMap<
  ThreePointShadowCaster,
  { geometry: THREE.BufferGeometry; sources: ReadonlyMap<string, Instances | number> }
>();

export function bindCellCasters(mesh: THREE.InstancedMesh, sources: ReadonlyMap<string, number>) {
  masks.set(mesh, { geometry: mesh.geometry, sources });
}

export function bindCasterSlots(
  mesh: THREE.InstancedMesh,
  cuts: readonly CasterCut[] | undefined,
  spots: readonly THREE.Matrix4[],
) {
  if (!cuts) return;
  const layout = shadowLayout(mesh.geometry, cuts);
  const sources = new Map<string, Instances>();
  for (const [slot, spot] of spots.entries()) {
    for (const { first, end, source } of casterRuns(layout.geometry, layout.cuts, spot)) {
      if (!source) continue;
      let slots = sources.get(source);
      if (!slots) sources.set(source, (slots = new Map()));
      let skip = slots.get(slot);
      if (!skip) slots.set(slot, (skip = []));
      skip.push({ start: first, count: end - first });
    }
  }
  masks.set(mesh, { geometry: layout.geometry, sources });
}

// A single scratch batch per caster retains every other instance. Only the affected
// instances need range draws. All draws share the original vertex data and distance material.
function rangeDraw(caster: THREE.InstancedMesh, geometry: THREE.BufferGeometry) {
  const mesh = geometry.hasAttribute('skinIndex')
    ? new THREE.InstancedMesh(geometry, caster.material, 1)
    : new THREE.Mesh(geometry, caster.material);
  if (mesh instanceof THREE.InstancedMesh) caster.addEventListener('dispose', () => mesh.dispose());
  const range = { start: 0, count: 0 };
  mesh.onBeforeShadow = () => {
    mesh.geometry.drawRange = range;
  };
  return { mesh, range };
}
const scratch = new WeakMap<
  THREE.InstancedMesh,
  { others?: THREE.InstancedMesh; runs: ReturnType<typeof rangeDraw>[] }
>();
// Compacted distance draws carry the original palette row in the unused
// affine bottom row. The leaf vertex program restores it before projection.
function copyCaster(
  draw: THREE.InstancedMesh,
  at: number,
  caster: THREE.InstancedMesh,
  slot: number,
) {
  draw.instanceMatrix.copyAt(at, caster.instanceMatrix, slot);
  if (draw.geometry.hasAttribute('skinIndex')) draw.instanceMatrix.array[at * 16 + 3] = slot + 1;
}
function placeRange(draw: THREE.Mesh, caster: THREE.InstancedMesh, slot: number) {
  if (draw instanceof THREE.InstancedMesh) {
    copyCaster(draw, 0, caster, slot);
    draw.instanceMatrix.needsUpdate = true;
    draw.matrixWorld.copy(caster.matrixWorld);
  } else {
    caster.getMatrixAt(slot, draw.matrixWorld);
    draw.matrixWorld.premultiply(caster.matrixWorld);
  }
}

function appendOtherCasters(
  out: ThreePointShadowCaster[],
  caster: THREE.InstancedMesh,
  slots: Instances | number,
  batch: { others?: THREE.InstancedMesh },
) {
  const { geometry, material } = caster;
  if ((typeof slots === 'number' ? 1 : slots.size) < caster.count) {
    if (!batch.others) {
      const other = (batch.others = new THREE.InstancedMesh(
        geometry,
        material,
        caster.instanceMatrix.count,
      ));
      caster.addEventListener('dispose', () => other.dispose());
    }
    const other = batch.others;
    other.count = 0;
    for (let i = 0; i < caster.count; i++) {
      if (typeof slots === 'number' ? slots !== i : !slots.has(i))
        copyCaster(other, other.count++, caster, i);
    }
    other.instanceMatrix.needsUpdate = true;
    other.matrixWorld.copy(caster.matrixWorld);
    other.customDistanceMaterial = caster.customDistanceMaterial;
    out.push(other);
  }
}
export function appendPointCaster(
  out: ThreePointShadowCaster[],
  caster: ThreePointShadowCaster,
  source: string | undefined,
) {
  const layout = source ? masks.get(caster) : undefined;
  const slots = layout && layout.sources.get(source!);
  if (!layout || slots === undefined || !(caster instanceof THREE.InstancedMesh)) {
    out.push(caster);
    return;
  }
  let batch = scratch.get(caster);
  if (!batch) scratch.set(caster, (batch = { runs: [] }));
  const { geometry } = caster;
  appendOtherCasters(out, caster, slots, batch);
  if (typeof slots === 'number') return;
  let used = 0;
  for (const [slot, skip] of slots) {
    let start = 0;
    for (let i = 0; i <= skip.length; i++) {
      const cut = skip[i];
      const count = (cut?.start ?? geometry.index!.count) - start;
      if (count > 0) {
        const { mesh: draw, range } = (batch.runs[used++] ??= rangeDraw(caster, layout.geometry));
        placeRange(draw, caster, slot);
        draw.customDistanceMaterial = caster.customDistanceMaterial;
        range.start = start;
        range.count = count;
        out.push(draw);
      }
      if (cut) start = cut.start + cut.count;
    }
  }
}
