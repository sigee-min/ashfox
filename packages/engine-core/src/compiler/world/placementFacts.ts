import { attachBridgeKits } from './bridgeKit';
import { fortKit, kitLookup, kitLevel, kitColumns } from './kitStamp';
import { placementWorldDirection } from './footprint';
import type { WorldKitStamp } from './contractCivil';
import { stackedPlacements, structureTop } from './village/towerStack';
import { scaleGeometry } from './placementShape';
import type {
  WorldProduct,
  WorldScatterInstance,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldStructureRef,
  WorldVillageProp,
} from './contract';
import { PlacementResolver } from './placement';
import type { PlacementGeometry } from './placementShape';
import { formatPoleConflict, poleClassOf } from './streetOccupancy';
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

const missingSupport = (
  resolver: PlacementResolver,
  k: WorldKitStamp,
  id: string,
  blocks: ReadonlySet<string>,
) =>
  Array.from(kitColumns(resolver.terrain, k)).find(({ x, z, height }) => {
    for (let y = height; y < k.position[1]; y++)
      if (!blocks.has([id, x, y, z].join(':'))) return true;
    return false;
  });
const verifyFoundations = (resolver: PlacementResolver, world: WorldProduct, issues: string[]) => {
  const blocks = new Set(
    world.civilBlocks
      ?.filter((b) => b.kind === 'foundation' && b.shape === 'full')
      .map((b) => [b.ownerId, b.x, b.y, b.z].join(':')),
  );
  for (const s of world.settlements) {
    for (const [i, k] of (s.village?.fortification?.kit ?? []).entries()) {
      const id = s.name + '/fort/' + i;
      if (k.position[1] !== kitLevel(resolver.terrain, k)) {
        issues.push(resolver.failure(id, k.position, 'detached fort base'));
        continue;
      }
      const missing = missingSupport(resolver, k, id, blocks);
      if (missing)
        issues.push(
          resolver.failure(id, [missing.x, missing.height, missing.z], 'missing foundation'),
        );
    }
  }
};
const verifyBridgeEnds = (b: WorldProduct['bridges'][number]) => {
  if (
    !b.spanEndpoints ||
    b.deckEnds.some((y) => y !== b.deckY) ||
    b.position[1] !== b.deckY ||
    b.spanEndpoints.some((end, i) =>
      end.some(
        (v, j) => v !== b.position[j * 2]! + (2 * i - 1) * b.direction[j]! * Math.floor(b.span / 2),
      ),
    )
  )
    throw new Error('detached bridge endpoint');
};
const checkKit = (
  resolver: PlacementResolver,
  issues: string[],
  owner: string,
  stamps: readonly WorldKitStamp[] | undefined,
  expected: readonly Omit<WorldKitStamp, 'footprint'>[],
  origin: WorldKitStamp['position'],
) => {
  const problem = expected.find((p, i) => {
    const k = stamps?.[i];
    return (
      !k ||
      k.structure !== p.structure ||
      k.facingDeg !== p.facingDeg ||
      p.position.some((v, j) => v !== k.position[j])
    );
  });
  if (problem || expected.length !== (stamps?.length ?? 0))
    issues.push(resolver.failure(owner, problem?.position ?? origin, 'detached kit stamp'));
};
const verifyKits = (resolver: PlacementResolver, world: WorldProduct, issues: string[]) => {
  const lookup = kitLookup(new Map(Object.entries(world.structures ?? {})), (alias) => {
    throw new Error('missing kit ' + alias);
  });
  for (const b of world.bridges) {
    try {
      verifyBridgeEnds(b);
      const [plan] = attachBridgeKits(
        [b],
        world.stampKits,
        resolver.terrain,
        lookup,
        (_, reason) => {
          throw new Error(reason);
        },
      );
      checkKit(resolver, issues, b.name, b.kit, plan!.kit!, b.position);
    } catch (error) {
      issues.push(resolver.failure(b.name, b.position, String(error)));
    }
  }
  for (const s of world.settlements) {
    const fort = s.village?.fortification;
    if (!fort) continue;
    try {
      const pieces = [...fort.gatehouses, ...fort.towers].map((part) => {
        const { ref, facingDeg } = fortKit(part, lookup, world.stampKits.fort);
        return {
          structure: ref.id,
          facingDeg,
          position: [part.pos[0], part.baseY, part.pos[1]] as const,
        };
      });
      checkKit(resolver, issues, s.name, fort.kit, pieces, pieces[0]?.position ?? [0, 0, 0]);
    } catch (error) {
      issues.push(resolver.failure(s.name, [0, 0, 0], String(error)));
    }
  }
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
    if (level !== p && ref && !resolver.solids.supportsLevel(level, ref))
      return resolver.failure(level.alias, level.position, 'unsupported stack contact');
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
  if (!spec?.hangs) {
    if (p.stretchX !== undefined || p.riseY !== undefined)
      return resolver.failure(id, p.position, 'unsupported ground transform');
    return resolver.reserveAsset(id, p.asset, p, geometry, p.scale);
  }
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

export const reserveScatter = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  p: WorldScatterInstance,
) => {
  if (fixtureSpecOf(fixtures, p.asset)?.hangs)
    return resolver.failure(
      p.scatterName,
      p.position,
      'ground scatter requires a freestanding asset',
    );
  const pose = { position: p.position, facingDeg: (p.rotationY * 180) / Math.PI };
  return resolver.reserveAsset(
    p.scatterName,
    p.asset,
    pose,
    groundGeometry(fixtures, p.asset, p.scale),
    p.scale,
  );
};

const checkPoleViolations = (
  world: WorldProduct,
  resolver: PlacementResolver,
  issues: string[],
) => {
  const pushPole = (
    id: string,
    asset: string,
    position: readonly [number, number, number],
    origin: 'explicit' | 'generated',
  ) => {
    const poleClass = poleClassOf(world.fixtures, asset);
    if (!poleClass) return;
    const conflict = resolver.streetOccupancy.reserve({
      id,
      asset,
      poleClass,
      origin,
      zoneKind: origin === 'explicit' ? 'explicit' : 'route',
      x: position[0],
      z: position[2],
      routeDistanceM: 0,
      source: { file: world.id, label: id },
    });
    if (conflict) issues.push(formatPoleConflict(conflict));
  };
  for (const poi of world.pois) pushPole(poi.name, poi.asset, poi.position, 'explicit');
  for (const settlement of world.settlements) {
    for (const p of settlement.village?.props ?? []) {
      pushPole(`${settlement.name}/${p.id}`, p.asset, p.position, 'generated');
    }
  }
  for (const [i, p] of world.scatters.entries()) {
    pushPole(`scatter:${p.scatterName}#${i}`, p.asset, p.position, 'generated');
  }
};

export const placementViolations = (world: WorldProduct): string[] => {
  const resolver = new PlacementResolver(world.heightfield, world);
  const issues = addStructures(resolver, world.settlements, world.structures ?? {}, world.bridges);
  verifyKits(resolver, world, issues);
  verifyFoundations(resolver, world, issues);
  resolver.addCivil(world.civilBlocks).issues.forEach((issue) => issues.push(issue));
  const check = (reason: string | null) => {
    if (reason) issues.push(reason);
  };
  for (const poi of world.pois) check(reservePoi(resolver, world.fixtures, poi));
  for (const settlement of world.settlements) {
    for (const p of settlement.village?.props ?? []) {
      check(reserveFixture(resolver, world.fixtures, p, p.id));
    }
  }
  for (const p of world.scatters) check(reserveScatter(resolver, world.fixtures, p));
  checkPoleViolations(world, resolver, issues);
  return issues;
};
