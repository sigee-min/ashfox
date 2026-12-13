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
  const [w, d] = spec?.half ?? [0.5, 0.5];
  return {
    footprint: [2 * w * scale, 2 * d * scale],
    pivot: [0, 0, 0],
    height: (spec?.structure?.heightM ?? spec?.solidM ?? 1) * scale,
  };
};

export const addStructures = (
  resolver: PlacementResolver,
  settlements: readonly WorldCompiledSettlement[],
  structures: Readonly<Record<string, WorldStructureRef>>,
) => {
  for (const s of settlements) {
    for (const p of s.placements) {
      const ref = structures[p.structure];
      if (ref) resolver.solids.add(p, ref);
    }
  }
};

export const reserveFixture = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  p: Pick<WorldVillageProp, 'asset' | 'position' | 'scale' | 'facingDeg' | 'riseY' | 'stretchX'>,
  id: string,
) => {
  const spec = fixtureSpecOf(fixtures, p.asset);
  const geometry = groundGeometry(fixtures, p.asset, p.scale);
  if (!spec?.hangs) return resolver.reserveGround(id, p, geometry);
  const [lo, hi] = spec.mountHeightM ?? [0, 0];
  const [w, d] = geometry.footprint;
  return resolver.reserveMount(
    id,
    { ...p, footprint: [w * (p.stretchX ?? 1), d] },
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
  const resolver = new PlacementResolver(world.heightfield);
  addStructures(resolver, world.settlements, world.structures ?? {});
  const issues: string[] = [];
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
      resolver.reserveGround(p.scatterName, pose, groundGeometry(world.fixtures, p.asset, p.scale)),
    );
  }
  return issues;
};
