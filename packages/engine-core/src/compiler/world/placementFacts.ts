import { placementWorldDirection } from './footprint';
import type { WorldKitStamp } from './contractCivil';
import { stackedPlacements, structureTop } from './village/towerStack';
import { scaleGeometry } from './placementShape';
import { boulevardFacing, boulevardGeometry } from './village/boulevard/furniture';
import type {
  WorldProduct,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldStructureRef,
  WorldVillageProp,
} from './contract';
import { PlacementResolver } from './placement';
import type { PlacementGeometry } from './placement';
import { fixtureSpecOf, type FixtureCatalog } from './village/propCatalog';

/** Ground envelope in world metres, expressed relative to the local mount. */
export const groundGeometry = (
  fixtures: FixtureCatalog,
  asset: string,
  scale: number,
): PlacementGeometry => {
  const spec = fixtureSpecOf(fixtures, asset);
  if (spec?.geometry) return scaleGeometry(spec.geometry, scale);
  const [w, d] = spec?.half ?? [0.5, 0.5];
  return {
    footprint: [2 * w * scale, 2 * d * scale],
    pivot: [0, 0, 0],
    height: (spec?.structure?.heightM ?? spec?.solidM ?? 1) * scale,
  };
};

const indexKit = (
  resolver: PlacementResolver,
  structures: Readonly<Record<string, WorldStructureRef>>,
  issues: string[],
  owner: string,
  stamps: readonly WorldKitStamp[] = [],
) => {
  for (const [i, k] of stamps.entries()) {
    const alias = owner + '/' + k.structure + '/' + i;
    const problem = resolver.reserveStructure(
      { ...k, alias, settlement: owner, padElevation: k.position[1], maxClearanceDelta: 0 },
      structures[k.structure],
    );
    if (problem) issues.push(problem);
  }
};

const indexBuilding = (
  resolver: PlacementResolver,
  structures: Readonly<Record<string, WorldStructureRef>>,
  p: WorldCompiledSettlement['placements'][number],
) => {
  const frame = p.stack?.frame;
  if (
    frame &&
    (!p.stack?.levels.length ||
      Math.abs(frame.offsetX) * 2 + frame.footprint[0] > p.footprint[0] ||
      frame.footprint[1] !== p.footprint[1])
  )
    return resolver.failure(p.alias, p.position, 'invalid stack frame');
  let base = p.padElevation;
  for (const level of stackedPlacements([p])) {
    if (level !== p && level.position[1] !== base)
      return resolver.failure(level.alias, level.position, 'detached stack level');
    const ref = structures[level.structure];
    const reason = resolver.reserveStructure(level, ref, level === p ? p.padElevation : undefined);
    if (reason) return reason;
    base += structureTop(ref!);
  }
  return null;
};

export const addStructures = (
  resolver: PlacementResolver,
  settlements: readonly WorldCompiledSettlement[],
  structures: Readonly<Record<string, WorldStructureRef>>,
  bridges: WorldProduct['bridges'],
) => {
  const issues: string[] = [];
  for (const bridge of bridges) indexKit(resolver, structures, issues, bridge.name, bridge.kit);
  for (const s of settlements) {
    indexKit(resolver, structures, issues, s.name, s.village?.fortification?.kit);
    for (const p of s.placements) {
      const reason = indexBuilding(resolver, structures, p);
      if (reason) issues.push(reason);
    }
  }
  return issues;
};

export const mountOffset = (geometry: PlacementGeometry, facingDeg: number, stretchX = 1) => {
  const [x, , z] = geometry.pivot;
  return placementWorldDirection({ facingDeg }, [x * stretchX, 0, z]);
};

export const reserveFixture = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  p: Pick<WorldVillageProp, 'asset' | 'position' | 'scale' | 'facingDeg' | 'riseY' | 'stretchX'>,
  id: string,
) => {
  const spec = fixtureSpecOf(fixtures, p.asset);
  const geometry = groundGeometry(fixtures, p.asset, p.scale);
  if (!spec?.hangs) return resolver.reserveAsset(id, p.asset, p, geometry, p.scale);
  const [lo, hi] = spec.mountHeightM ?? [0, 0];
  const [w, d] = geometry.footprint;
  const [dx, , dz] = mountOffset(geometry, p.facingDeg, p.stretchX);
  const [x, y, z] = p.position;
  return resolver.reserveMount(
    id,
    { ...p, position: [x + dx, y, z + dz], footprint: [w * (p.stretchX ?? 1), d] },
    [lo * p.scale, hi * p.scale],
    p.riseY ?? 0,
    p.stretchX !== undefined,
  );
};
export const reservePoi = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  poi: WorldCompiledPoi,
) => reserveFixture(resolver, fixtures, poi, poi.name);

export const placementViolations = (world: WorldProduct): string[] => {
  const resolver = new PlacementResolver(world.heightfield, world);
  const issues = addStructures(resolver, world.settlements, world.structures ?? {}, world.bridges);
  resolver.addCivil(world.civilBlocks);
  const check = (reason: string | null) => {
    if (reason) issues.push(reason);
  };
  for (const poi of world.pois) check(reservePoi(resolver, world.fixtures, poi));
  for (const section of world.boulevards) {
    const facingDeg = boulevardFacing(section);
    for (const slot of [...section.furnitureSlots, ...section.treePits]) {
      const geometry =
        'size' in slot
          ? boulevardGeometry(slot.size, slot.size)
          : boulevardGeometry(slot.halfLength * 2, slot.halfWidth * 2);
      check(resolver.reserveGround(slot.id, { position: slot.position, facingDeg }, geometry));
    }
  }
  for (const settlement of world.settlements) {
    for (const p of settlement.village?.props ?? []) {
      check(reserveFixture(resolver, world.fixtures, p, p.id));
    }
  }
  for (const p of world.scatters) {
    const pose = { position: p.position, facingDeg: (p.rotationY * 180) / Math.PI };
    check(
      resolver.reserveAsset(
        p.scatterName,
        p.asset,
        pose,
        groundGeometry(world.fixtures, p.asset, p.scale),
        p.scale,
      ),
    );
  }
  return issues;
};
