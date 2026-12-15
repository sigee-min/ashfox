import { testThemes } from '../support/look';
import { LocalSites } from '../../src/compiler/world/village/localSites';
import { SettlementKeepouts } from '../../src/compiler/world/village/planningContext';
import { ClearanceIndex } from '../../src/compiler/world/village/siteClearance';
import assert from 'node:assert/strict';
import {
  ALIAS_COLLISION_SRC,
  ALIAS_ROLES,
  ALIAS_SIZES,
  wrapInfillWorld,
} from '../support/sealvillages';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldCompiledPlacement, WorldProduct } from '../../src/compiler/world/contract';
import { assertPlacementLayout } from '../../src/compiler/world/layout';
import type { VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { infillStreetFronts } from '../../src/compiler/world/village/lots';
import { placeRequestedBuildings } from '../../src/compiler/world/village/planRequests';
import { createStreetProbe } from '../../src/compiler/world/village/plazaGrade';
import { PriorPlacements, type SitePlanCtx } from '../../src/compiler/world/village/siteCheck';
import { makeStreetEdge } from '../../src/compiler/world/village/streetContext';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { createSettlementAliasAllocator } from '../../src/project/world/parseVillage';
import { compileTestWorld, testWorldStructures } from '../support/world';

const assertSettlementIdentityInvariants = (
  prod: WorldProduct,
  settlementName: string,
  authoredAliases: readonly string[],
): void => {
  const s = prod.settlements.find((it) => it.name === settlementName)!;
  assert.ok(s.village, `${settlementName} compiles as a declarative village`);
  const aliases = s.placements.map((p) => p.alias);
  assert.equal(new Set(aliases).size, aliases.length, 'placement aliases are unique');
  for (const authored of authoredAliases) {
    assert.ok(aliases.includes(authored), `authored alias ${authored} is preserved verbatim`);
  }
  const parcels = s.village.parcels ?? [];
  const parcelIds = parcels.map((p) => p.id);
  assert.equal(new Set(parcelIds).size, parcelIds.length, 'parcel IDs are unique');
  for (const parcel of parcels) {
    if (!parcel.occupiedBy) continue;
    const owners = s.placements.filter((p) => p.alias === parcel.occupiedBy);
    assert.equal(
      owners.length,
      1,
      `occupied parcel ${parcel.id} resolves to exactly one placement`,
    );
    assert.equal(
      owners[0]!.parcelId,
      parcel.id,
      `placement ${owners[0]!.alias} binds ${parcel.id}`,
    );
  }
  const parcelsById = new Map(parcels.map((p) => [p.id, p]));
  for (const p of s.placements) {
    if (!p.parcelId) continue;
    assert.equal(parcelsById.get(p.parcelId)?.occupiedBy, p.alias);
  }
  const lanes = s.village.lanes;
  assert.equal(new Set(lanes.map((l) => l.id)).size, lanes.length, 'lane IDs are unique');
  const doorTargets = lanes.flatMap((l) => (l.targetAlias ? [l.targetAlias] : []));
  assert.equal(new Set(doorTargets).size, doorTargets.length, 'door connector targets are unique');
  assert.deepEqual([...doorTargets].sort(), [...aliases].sort());
  const prefix = `entrance:${s.name}:`;
  const entrances = prod.navGraph.nodes.filter((n) => n.id.startsWith(prefix)).map((n) => n.id);
  assert.equal(new Set(entrances).size, entrances.length, 'nav entrance IDs are unique');
  assert.deepEqual([...entrances].sort(), aliases.map((a) => `${prefix}${a}`).sort());
};

const snapshotIdentity = (prod: WorldProduct, settlementName: string) => {
  const s = prod.settlements.find((it) => it.name === settlementName)!;
  const prefix = `entrance:${s.name}:`;
  return {
    placements: s.placements.map((p) => ({
      alias: p.alias,
      structure: p.structure,
      parcelId: p.parcelId,
    })),
    parcels: (s.village?.parcels ?? []).map((p) => ({ id: p.id, occupiedBy: p.occupiedBy })),
    lanes: (s.village?.lanes ?? []).map((l) => ({ id: l.id, targetAlias: l.targetAlias })),
    entrances: prod.navGraph.nodes.filter((n) => n.id.startsWith(prefix)).map((n) => n.id),
  };
};

// 1. Canonical settlement-local alias allocator skips pre-reserved names across namespaces.
{
  const alloc = createSettlementAliasAllocator(['lot_1', 'lot_3', 'vacant_1', 'house_2']);
  assert.equal(alloc.reserve('lot_1'), false);
  assert.equal(alloc.reserve('custom'), true);
  assert.equal(alloc.allocateNamed('house'), 'house');
  assert.equal(alloc.allocateNamed('house'), 'house_3');
  assert.equal(alloc.allocateIndexed('lot'), 'lot_2');
  assert.equal(alloc.allocateIndexed('lot'), 'lot_4');
  assert.equal(alloc.allocateIndexed('vacant'), 'vacant_2');
}

// 2. Explicitly positioned and auto-positioned authored buildings named lot_* never collide with infill.
{
  const unit = parseWorldSource(ALIAS_COLLISION_SRC, 'explicit_auto_collision.ashfox');
  const prodA = compileTestWorld(unit, ALIAS_SIZES, ALIAS_ROLES);
  const prodB = compileTestWorld(unit, ALIAS_SIZES, ALIAS_ROLES);
  const authored: readonly string[] = ['lot_1', 'lot_2', 'lot_3', 'lot_4', 'vacant_1'];
  assertSettlementIdentityInvariants(prodA, 'oakford', authored);

  const oakford = prodA.settlements[0]!;
  assert.equal(oakford.placements.find((p) => p.alias === 'lot_1')?.structure, 'tavern');
  assert.equal(oakford.placements.find((p) => p.alias === 'lot_1')?.parcelId, undefined);
  assert.equal(oakford.placements.find((p) => p.alias === 'lot_2')?.structure, 'timber_house');
  assert.equal(oakford.placements.find((p) => p.alias === 'lot_2')?.parcelId, 'lot_2');
  const infill = oakford.placements.filter((p) => !authored.includes(p.alias));
  assert.ok(infill.length >= 2, `expected infill buildings to be placed, got ${infill.length}`);
  assert.ok(infill.every((p) => p.alias.startsWith('lot_')));
  assert.equal(infill[0]!.alias, 'lot_5', 'generated infill skips authored lot_1..lot_4');

  const bundle = buildWorldGltfBundle(prodA);
  const audit = evaluateWorldAudit(prodA, bundle);
  assert.equal(audit.passed, true, `audit failed: ${JSON.stringify(audit.hardGates)}`);
  assert.deepEqual(
    snapshotIdentity(prodA, 'oakford'),
    snapshotIdentity(prodB, 'oakford'),
    'generated aliases and IDs stay deterministic across repeated builds',
  );
}

// 3. Auto-positioned authored building colliding with ctx.local.parcels.length + 1 (lot_3 with 2 authored lots).
{
  const src = wrapInfillWorld(
    `
  settlement millford {
    at = (0, 0);
    radius = 40;
    tier = town;
    plan = crossroads;
    center = well;
    flatten { elevation = 24; blend = 6; }
    buildings {
      tavern as inn;
      timber_house as lot_3;
    }
  }`,
    `
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/timber_house.ashfox" as timber_house;`,
  );
  const unit = parseWorldSource(src, 'auto_only_collision.ashfox');
  const prod = compileTestWorld(unit, ALIAS_SIZES, ALIAS_ROLES);
  assertSettlementIdentityInvariants(prod, 'millford', ['inn', 'lot_3']);

  const millford = prod.settlements[0]!;
  assert.equal(millford.placements.find((p) => p.alias === 'lot_3')?.structure, 'timber_house');
  const infill = millford.placements.filter((p) => p.alias !== 'inn' && p.alias !== 'lot_3');
  assert.ok(infill.length >= 3, `expected >= 3 infill buildings, got ${infill.length}`);
  assert.deepEqual(
    infill.slice(0, 3).map((p) => p.alias),
    ['lot_1', 'lot_2', 'lot_4'],
    'infill skips auto-positioned authored lot_3 cleanly',
  );
}

// 4. Vacant lots reserve in the same allocator namespace and skip authored vacant_* / lot_* aliases.
{
  const file = 'vacant_collision.ashfox';
  const unit = parseWorldSource(
    wrapInfillWorld(
      `
    settlement bridgeford {
      at = (0, 0);
      radius = 42;
      tier = town;
      plan = main_street;
      center = none;
      flatten { elevation = 24; blend = 6; }
      buildings {
        use lot_1 : tavern { offset = (-24, 0, -24); }
        use vacant_1 : timber_house { offset = (24, 0, -24); }
      }
    }`,
      `
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/timber_house.ashfox" as timber_house;`,
    ),
    file,
  );
  const spec = unit.settlements[0]!;
  const size = unit.terrain.size;
  const gridSize = size + 1;
  const cells = gridSize ** 2;
  const heights = new Float32Array(cells).fill(24);
  const env: VillageTerrainEnv = {
    chunkSize: 32,
    size,
    gridSize,
    cellSize: 1,
    seaLevel: 0,
    heights,
    baseHeights: heights,
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
    lockedPads: new Uint8Array(cells),
  };
  const edge = makeStreetEdge(
    env,
    'main_0',
    'w',
    'e',
    'avenue',
    4,
    [
      [-32, 0],
      [32, 0],
    ],
    0,
  );
  const corridors = new ClearanceIndex();
  corridors.add({ a: [-22, 8], b: [-12, 8], halfClear: 5, owners: [] });
  const ctx: SitePlanCtx = {
    spec,
    env,
    theme: testThemes.medieval_town,
    plazaCenter: [0, 0],
    plazaRadius: 5,
    plazaElevation: 24,
    zoning: {
      env,
      center: [0, 0],
      plazaRadius: 5,
      plazaElevation: 24,
      radius: spec.radius,
      tier: 'town',
      plan: 'main_street',
      theme: testThemes.medieval_town,
      waterEdges: [],
    },
    gradeAt: () => 24,
    nearestStreet: createStreetProbe(
      {
        nodes: [
          { id: 'w', pos: [-32, 0], kind: 'junction', elevation: 24 },
          { id: 'e', pos: [32, 0], kind: 'junction', elevation: 24 },
        ],
        edges: [edge],
      },
      [0, 0],
      24,
    ),
    edges: [edge],
    local: new LocalSites(),
    prior: new PriorPlacements(),
    world: { keepouts: new SettlementKeepouts(), corridors },
    anchors: [],
  };
  const structures = testWorldStructures(unit, ALIAS_SIZES, ALIAS_ROLES);
  assert.equal(
    placeRequestedBuildings(ctx, structures, file, 'last', () => {}),
    null,
  );
  const report = infillStreetFronts(ctx, structures);
  assert.ok(report.vacantLots.length >= 1, 'corridor creates at least one vacant lot');
  assert.equal(report.vacantLots[0]!.id, 'vacant_2', 'vacant lots skip authored vacant_1');
  const entryAliases = ctx.local.entries.map((e) => e.placement.alias);
  assert.equal(new Set(entryAliases).size, entryAliases.length, 'entry aliases stay unique');
  assert.ok(entryAliases.includes('lot_2'), 'infill skips authored lot_1');
  assert.ok(
    report.vacantLots.every((v) => !entryAliases.includes(v.id)),
    'vacant lot IDs never collide with placement aliases',
  );
  const parcelIds = ctx.local.parcels.map((p) => p.id);
  assert.equal(
    new Set(parcelIds).size,
    parcelIds.length,
    'parcel IDs stay unique with vacant lots',
  );
}

// 5. Downstream layout validation fails closed if duplicate aliases ever reach it.
{
  const span = {
    start: { offset: 0, line: 1, column: 1 },
    end: { offset: 1, line: 1, column: 2 },
  };
  const makePlacement = (settlement: string, alias: string, x: number) => ({
    placement: {
      settlement,
      structure: 'timber_house',
      alias,
      position: [x, 10, 0] as const,
      facingDeg: 0 as const,
      footprint: [8, 8] as const,
      padElevation: 10,
      maxClearanceDelta: 0,
    },
    span,
  });
  assert.throws(
    () =>
      assertPlacementLayout(
        [makePlacement('oakford', 'lot_1', -20), makePlacement('oakford', 'lot_1', 20)],
        192,
        'dup.ashfox',
      ),
    (err: unknown) => err instanceof WorldInputError && err.detail.code === 'world.layout',
  );
  assert.doesNotThrow(() =>
    assertPlacementLayout(
      [makePlacement('oakford', 'lot_1', -20), makePlacement('millford', 'lot_1', 20)],
      192,
      'distinct_settlements.ashfox',
    ),
  );

  // The right lot was inserted first but the wide 90-degree lot visits the left bin first.
  const right = makePlacement('oakford', 'right', 20);
  const left = makePlacement('oakford', 'left', -20);
  for (const facingDeg of [90, 270] as const) {
    const wide = (depth: number) => ({
      span,
      placement: {
        ...makePlacement('oakford', 'wide', 0).placement,
        footprint: [2, depth] as const,
        facingDeg,
      },
    });
    assertPlacementLayout([right, left, wide(32)], 192, 'touch.ashfox');
    assertPlacementLayout([right, left, wide(32.000001)], 192, 'epsilon.ashfox');
    assert.throws(
      () => assertPlacementLayout([right, left, wide(34)], 192, 'conflict.ashfox'),
      (err: unknown) =>
        err instanceof WorldInputError &&
        err.detail.expected === 'place wide clear of oakford.right',
    );
  }

  // Bounds and terrain validation read each yaw locally. Each exact pair
  // additionally reads both yaws, so compare against isolated placements.
  const yawReads = (count: number, step: number) => {
    let reads = 0;
    const lots = Array.from({ length: count }, (_, i) => {
      const placement: WorldCompiledPlacement = {
        ...makePlacement('oakford', String(i), 0).placement,
        position: [(i % 64) * step - 320, 10, Math.floor(i / 64) * step - 320],
        get facingDeg() {
          reads += 1;
          return 180 as const;
        },
      };
      return { placement, span };
    });
    assertPlacementLayout(lots, 1024, 'scale.ashfox');
    return reads;
  };
  const isolated = yawReads(1, 10);
  assert.ok(yawReads(2, 8) > 2 * isolated, 'edge contact reaches the exact predicate');
  for (const count of [2000, 4000]) {
    assert.equal(yawReads(count, 10), count * isolated, 'no exact pairs even in shared bins');
  }
}

console.log('villagealias tests ok');
