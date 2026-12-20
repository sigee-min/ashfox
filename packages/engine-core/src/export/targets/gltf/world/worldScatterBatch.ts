import {
  isLatticeFixtureRole,
  WORLD_LATTICE_FIXTURE,
} from '../../../../../../../packages/library/sdk/spec/lightFixtures';
import { linearFactor } from '../../../../textures/colorSpace';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { sampleVoxelColumnWater, isWetColumn } from './worldColumns';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { fixtureSpecOf } from '../../../../compiler/world/village/propCatalog';
import { hash2d } from '../../../../math/noise';
import {
  compileStructurePropBundle,
  type ModelPropBundle,
  type PropGeometry,
} from './worldModelProp';
import { isBlockStampedAsset, placedStandingPose, type PlacedWorldProp } from './worldTreeIndex';
import { splitInstancedPropPaint, type InstancedPropParts } from './worldScatterPaint';
import { type CompiledPropModels, resolvePropBundle } from './propBundle';

export type { PlacedWorldProp };

export type InstancedWorldProp =
  | PlacedWorldProp
  | (PlacedWorldProp & { readonly bundle: ModelPropBundle; readonly latticeFixture?: boolean });

type FixtureSource = Pick<WorldProduct, 'fixtures' | 'structures' | 'id' | 'surfaces'>;

function hasFixture(product: FixtureSource, asset: string) {
  const structure = fixtureSpecOf(product.fixtures, asset)?.structure;
  if (!structure) return !!fixtureSpecOf(product.fixtures, asset);
  const ref = product.structures?.[structure.id];
  return ref && compileStructurePropBundle(product, ref);
}
const fixtureCaches = new WeakMap<WorldProduct, Map<string, ModelPropBundle>>();
const fixtureBundle = (product: WorldProduct, prop: PlacedWorldProp) => {
  const structure = fixtureSpecOf(product.fixtures, prop.asset)?.structure;
  const ref = structure && product.structures?.[structure.id];
  if (!ref?.grid) return undefined;
  const [x, y, z] = prop.position;
  const { height, waterLevel } = sampleVoxelColumnWater(product, x, z);
  const layer = (h: number) =>
    Math.round((h - y) / (prop.scaleVec?.[1] ?? prop.scale)) - (ref.grid!.originY ?? 0);
  const ground = layer(height),
    water = isWetColumn(height, waterLevel) ? layer(waterLevel) : -1;
  const key = JSON.stringify([prop.asset, ground, water]);
  const cache = fixtureCaches.get(product) ?? new Map<string, ModelPropBundle>();
  fixtureCaches.set(product, cache);
  const bundle = cache.get(key) ?? compileStructurePropBundle(product, ref, { ground, water });
  if (!bundle) return undefined;
  cache.set(key, bundle);
  return bundle;
};

export const collectInstancedProps = (
  product: WorldProduct,
  props: readonly PlacedWorldProp[],
): InstancedWorldProp[] => {
  const instances: InstancedWorldProp[] = [];
  for (const prop of props) {
    const spec = fixtureSpecOf(product.fixtures, prop.asset);
    const latticeFixture = isLatticeFixtureRole(spec?.light?.fixture);
    if (product.models?.has(prop.asset) || (spec && !spec.structure))
      instances.push(
        spec?.mountHeightM || spec?.paints || latticeFixture
          ? {
              ...prop,
              mountTop: spec?.mountHeightM?.[1],
              paints: spec?.paints,
              ...(latticeFixture ? { latticeFixture } : {}),
            }
          : prop,
      );
    else {
      const bundle = fixtureBundle(product, prop);
      if (bundle)
        instances.push({ ...prop, bundle, ...(latticeFixture ? { latticeFixture } : {}) });
    }
  }
  return instances;
};

/** Every authored POI and settlement prop standing inside a region. */
export const collectStandingProps = (
  product: Pick<WorldProduct, 'pois' | 'settlements'>,
  inBox: (x: number, z: number) => boolean,
): {
  readonly pois: readonly PlacedWorldProp[];
  readonly village: readonly PlacedWorldProp[];
} => {
  const inside = (p: { readonly position: readonly [number, number, number] }) =>
    inBox(p.position[0], p.position[2]);
  return {
    pois: product.pois.filter(inside).map(placedStandingPose),
    village: product.settlements.flatMap((s) =>
      (s.village?.props ?? []).filter(inside).map(placedStandingPose),
    ),
  };
};

/** Authored assets with neither a block form nor catalog geometry, as `owner:asset`. */
export const listUndrawnAssets = (
  product: FixtureSource & Pick<WorldProduct, 'growth' | 'pois' | 'source' | 'models'>,
): readonly string[] =>
  [
    ...product.pois.map((p) => ({ owner: p.name, asset: p.asset })),
    ...product.source.scatters.map((s) => ({ owner: s.name, asset: s.asset })),
  ]
    .filter(
      ({ asset }) =>
        !product.models?.has(asset) &&
        !isBlockStampedAsset(product.growth, asset) &&
        !hasFixture(product, asset),
    )
    .map(({ owner, asset }) => `${owner}:${asset}`);

type PaintGroup = { ids: string[]; parts?: InstancedPropParts };
const paintCache = new WeakMap<CompiledPropModels, WeakMap<readonly string[], PaintGroup>>();
const paintGroup = (inst: InstancedWorldProp, models: CompiledPropModels | undefined) => {
  const { paints, mountTop } = inst;
  if (!paints || !models) return;
  const groups = paintCache.get(models) ?? new WeakMap<readonly string[], PaintGroup>();
  const cached = groups.get(paints);
  if (cached) return cached;
  const ids = paints.filter((id) => models.has(id)).sort();
  const solids = new Map(ids.map((id) => [id, resolvePropBundle(id, models, mountTop).solid]));
  const group = { ids, parts: ids.length > 1 ? splitInstancedPropPaint(solids) : undefined };
  groups.set(paints, group);
  paintCache.set(models, groups);
  return group;
};
export const placedPropModelId = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
): string => {
  const ids = paintGroup(inst, models)?.ids;
  if (!ids?.length) return inst.asset;
  const [x, , z] = inst.position;
  const sample = hash2d(Math.round(x * 100), Math.round(z * 100), 0);
  return ids[Math.floor(sample * ids.length)] ?? inst.asset;
};
export const instancedPropParts = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
) => paintGroup(inst, models)?.parts;

const CAGE_FACES: readonly {
  readonly normal: readonly [number, number, number];
  readonly corners: readonly (readonly [0 | 1, 0 | 1, 0 | 1])[];
}[] = [
  {
    normal: [1, 0, 0],
    corners: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  },
  {
    normal: [-1, 0, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
  {
    normal: [0, 1, 0],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0],
    ],
  },
  {
    normal: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  {
    normal: [0, 0, 1],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  {
    normal: [0, 0, -1],
    corners: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
  },
];

const geomBox = (geom: PropGeometry) => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < geom.positions.length; i += 3) {
    for (let a = 0; a < 3; a += 1) {
      const v = geom.positions[i + a]!;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
  }
  return { min, max };
};

const outerCornerQuadrant = (
  positions: readonly number[],
  a: number,
  b: number,
  c: number,
  cx: number,
  cz: number,
  marginX: number,
  marginZ: number,
): number => {
  let triQuad = -1;
  for (const v of [a, b, c]) {
    const dx = positions[v]! - cx;
    const dz = positions[v + 2]! - cz;
    if (Math.abs(dx) <= marginX || Math.abs(dz) <= marginZ) return -1;
    const q = (dx >= 0 ? 1 : 0) | (dz >= 0 ? 2 : 0);
    if (triQuad < 0) triQuad = q;
    else if (triQuad !== q) return -1;
  }
  return triQuad;
};

const hasOpenLatticeAroundCore = (
  solid: PropGeometry,
  eMin: readonly [number, number, number],
  eMax: readonly [number, number, number],
): boolean => {
  const cx = (eMin[0] + eMax[0]) * 0.5;
  const cz = (eMin[2] + eMax[2]) * 0.5;
  const halfX = (eMax[0] - eMin[0]) * 0.5;
  const halfZ = (eMax[2] - eMin[2]) * 0.5;
  const minSpanY = (eMax[1] - eMin[1]) * WORLD_LATTICE_FIXTURE.coreHeightRatio;
  if (!(halfX > 0 && halfZ > 0 && minSpanY > 0)) return false;
  const marginX = halfX * (1 + WORLD_LATTICE_FIXTURE.postRatio * 0.5);
  const marginZ = halfZ * (1 + WORLD_LATTICE_FIXTURE.postRatio * 0.5);
  let quads = 0;
  for (let i = 0; i + 2 < solid.indices.length; i += 3) {
    const a = solid.indices[i]! * 3;
    const b = solid.indices[i + 1]! * 3;
    const c = solid.indices[i + 2]! * 3;
    const yLo = Math.max(
      eMin[1],
      Math.min(solid.positions[a + 1]!, solid.positions[b + 1]!, solid.positions[c + 1]!),
    );
    const yHi = Math.min(
      eMax[1],
      Math.max(solid.positions[a + 1]!, solid.positions[b + 1]!, solid.positions[c + 1]!),
    );
    if (yHi - yLo < minSpanY) continue;
    const q = outerCornerQuadrant(solid.positions, a, b, c, cx, cz, marginX, marginZ);
    if (q < 0) continue;
    quads |= 1 << q;
    if (quads === 0b1111) return true;
  }
  return false;
};

type LatticeDims = {
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly postX: number;
  readonly railY: number;
  readonly postZ: number;
};

const memberSize = (span: number, ratio: number): number =>
  Math.min(span * (1 - WORLD_LATTICE_FIXTURE.minApertureRatio) * 0.5, Math.max(0.02, span * ratio));

const hasPositiveMemberSplit = (lo: number, hi: number, t: number): boolean =>
  t > 0 && lo < lo + t && lo + t < hi - t && hi - t < hi;

const latticeMembers = (
  eMin: readonly [number, number, number],
  eMax: readonly [number, number, number],
): LatticeDims | undefined => {
  const sx = eMax[0] - eMin[0];
  const sy = eMax[1] - eMin[1];
  const sz = eMax[2] - eMin[2];
  if (![...eMin, ...eMax, sx, sy, sz].every(Number.isFinite) || sx <= 0 || sy <= 0 || sz <= 0)
    return undefined;
  const postX = memberSize(sx, WORLD_LATTICE_FIXTURE.postRatio);
  const railY = memberSize(sy, WORLD_LATTICE_FIXTURE.railRatio);
  const postZ = memberSize(sz, WORLD_LATTICE_FIXTURE.postRatio);
  if (
    !hasPositiveMemberSplit(eMin[0], eMax[0], postX) ||
    !hasPositiveMemberSplit(eMin[1], eMax[1], railY) ||
    !hasPositiveMemberSplit(eMin[2], eMax[2], postZ)
  )
    return undefined;
  return { sx, sy, sz, postX, railY, postZ };
};

const appendCageBox = (
  pos: number[],
  nrm: number[],
  uvs: number[],
  roles: string[],
  col: number[],
  idx: number[],
  lo: readonly [number, number, number],
  hi: readonly [number, number, number],
): void => {
  const rgb = linearFactor(0.035, 0.038, 0.055);
  for (const face of CAGE_FACES) {
    const base = pos.length / 3;
    for (const [fx, fy, fz] of face.corners) {
      pos.push(fx ? hi[0] : lo[0], fy ? hi[1] : lo[1], fz ? hi[2] : lo[2]);
      nrm.push(face.normal[0], face.normal[1], face.normal[2]);
      roles.push('prop_metal');
      col.push(rgb[0], rgb[1], rgb[2], 1);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
};

const axisCoreScale = (base: number, span: number, member: number): number =>
  Math.min(base, ((span - 2 * member) / span) * (1 - WORLD_LATTICE_FIXTURE.coreInsetRatio));

const shrinkCoreGeometry = (
  emissive: PropGeometry,
  center: readonly [number, number, number],
  dims: LatticeDims,
): PropGeometry => {
  const xzScale = Math.max(0.25, 1 - WORLD_LATTICE_FIXTURE.coreInsetRatio * 2);
  const scales: readonly [number, number, number] = [
    axisCoreScale(xzScale, dims.sx, dims.postX),
    axisCoreScale(WORLD_LATTICE_FIXTURE.coreHeightRatio, dims.sy, dims.railY),
    axisCoreScale(xzScale, dims.sz, dims.postZ),
  ];
  const positions = emissive.positions.map((v, i) => {
    const axis = i % 3;
    return center[axis]! + (v - center[axis]!) * scales[axis]!;
  });
  return { ...emissive, positions };
};

const buildLatticeFrameGeometry = (
  solid: PropGeometry,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  { postX, railY, postZ }: LatticeDims,
): PropGeometry => {
  const pos = [...solid.positions];
  const nrm = [...solid.normals];
  const uvs = [...solid.uvs];
  const roles = [...solid.roles];
  const col = Array.from(solid.colors.values);
  const idx = [...solid.indices];
  const box = (a: number, b: number, c: number, d: number, e: number, f: number) =>
    appendCageBox(pos, nrm, uvs, roles, col, idx, [a, b, c], [d, e, f]);
  box(x0, y0, z0, x0 + postX, y1, z0 + postZ);
  box(x1 - postX, y0, z0, x1, y1, z0 + postZ);
  box(x0, y0, z1 - postZ, x0 + postX, y1, z1);
  box(x1 - postX, y0, z1 - postZ, x1, y1, z1);
  for (const ry of [y0, y1 - railY]) {
    box(x0 + postX, ry, z0, x1 - postX, ry + railY, z0 + postZ);
    box(x0 + postX, ry, z1 - postZ, x1 - postX, ry + railY, z1);
    box(x0, ry, z0 + postZ, x0 + postX, ry + railY, z1 - postZ);
    box(x1 - postX, ry, z0 + postZ, x1, ry + railY, z1 - postZ);
  }
  return {
    positions: pos,
    normals: nrm,
    uvs,
    roles,
    colors: linearVertexColors(col, 4),
    indices: idx,
  };
};

const latticeCache = new WeakMap<ModelPropBundle, ModelPropBundle>();

/** Lowers bare user-authored luminous lamp cores into an open metal lattice cage with a recessed core. */
const lowerOpenLatticeFixture = (bundle: ModelPropBundle): ModelPropBundle => {
  if (!bundle.emissive?.indices.length) return bundle;
  const cached = latticeCache.get(bundle);
  if (cached) return cached;
  const { min: eMin, max: eMax } = geomBox(bundle.emissive);
  const dims = latticeMembers(eMin, eMax);
  if (!dims || hasOpenLatticeAroundCore(bundle.solid, eMin, eMax)) {
    latticeCache.set(bundle, bundle);
    return bundle;
  }
  const center: readonly [number, number, number] = [
    (eMin[0] + eMax[0]) * 0.5,
    (eMin[1] + eMax[1]) * 0.5,
    (eMin[2] + eMax[2]) * 0.5,
  ];
  const lowered: ModelPropBundle = {
    solid: buildLatticeFrameGeometry(
      bundle.solid,
      eMin[0],
      eMin[1],
      eMin[2],
      eMax[0],
      eMax[1],
      eMax[2],
      dims,
    ),
    emissive: shrinkCoreGeometry(bundle.emissive, center, dims),
    bounds: bundle.bounds,
  };
  latticeCache.set(bundle, lowered);
  latticeCache.set(lowered, lowered);
  return lowered;
};

export const resolvePlacedPropBundle = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
): ModelPropBundle => {
  const bundle =
    'bundle' in inst
      ? inst.bundle
      : resolvePropBundle(placedPropModelId(inst, models), models, inst.mountTop);
  return 'latticeFixture' in inst && inst.latticeFixture ? lowerOpenLatticeFixture(bundle) : bundle;
};
