import type {
  WorldCompiledSettlement,
  WorldProduct,
  WorldVillageProp,
} from '../../compiler/world/contract';
import { placementCorners } from '../../compiler/world/footprint';
import { buildingRoleProfile } from '../../compiler/world/village';
import { listUndrawnAssets } from '../../export/targets/gltf/world/worldScatterBatch';

export type VillageLifeGateId =
  | 'lot_occupancy'
  | 'unique_landmarks'
  | 'authored_radius'
  | 'settlement_dressing'
  | 'drawn_prop_assets';

interface VillageLifeGateResult {
  readonly id: VillageLifeGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
}

type Village = NonNullable<WorldCompiledSettlement['village']>;
type SettlementCheck = (
  s: WorldCompiledSettlement,
  village: Village,
  product: WorldProduct,
) => readonly string[];

const MIN_LOT_OCCUPANCY = 0.7;
const RADIUS_TOLERANCE_M = 0.05;

/** Building lots of a settlement and how many of them a building stands on. */
export const measureLotOccupancy = (
  s: WorldCompiledSettlement,
): { readonly lots: number; readonly filled: number } => {
  const housed = new Set(s.placements.flatMap((p) => (p.parcelId ? [p.parcelId] : [])));
  const fields = new Set((s.village?.farmPlots ?? []).map((f) => f.id));
  const lots = (s.village?.parcels ?? []).filter((p) => !fields.has(p.id));
  return { lots: lots.length, filled: lots.filter((p) => housed.has(p.id)).length };
};

const checkOccupancy: SettlementCheck = (s, village) => {
  if (!village.placementReport?.infillCandidates) return [];
  const { lots, filled } = measureLotOccupancy(s);
  return filled >= lots * MIN_LOT_OCCUPANCY ? [] : [`${s.name}:${filled}/${lots}`];
};

const authoredBuildings = (product: WorldProduct, s: WorldCompiledSettlement) =>
  new Map(
    product.source.settlements.find((x) => x.name === s.name)?.buildings.map((b) => [b.alias, b]),
  );

const checkLandmarks: SettlementCheck = (s, _village, product) => {
  const authored = authoredBuildings(product, s);
  return s.placements
    .filter((p) => !authored.has(p.alias) && !buildingRoleProfile(p.role).infill)
    .map((p) => `${s.name}.${p.alias}:${p.structure}`);
};

const checkRadius: SettlementCheck = (s, village, product) => {
  const limit = village.placementReport?.authoredRadius;
  if (limit === undefined) return [];
  const authored = authoredBuildings(product, s);
  return s.placements
    .filter((p) => {
      const b = authored.get(p.alias);
      if (b?.at ?? b?.offset) return false;
      return placementCorners(p).some(
        ([x, z]) => Math.hypot(x - s.at[0], z - s.at[1]) > limit + RADIUS_TOLERANCE_M,
      );
    })
    .map((p) => `${s.name}.${p.alias}`);
};

/** A few refused spots are tight yards; a kind refused everywhere is a broken anchor. */
const MIN_KIND_REQUESTS = 6;
const CENTERPIECE_KINDS: ReadonlySet<string> = new Set(['well', 'fountain', 'hearth']);

const summarizeDressing = (props: readonly WorldVillageProp[]) => {
  type Role = NonNullable<WorldVillageProp['farmDressing']>['role'];
  const byPlot = new Map<string, Set<Role>>();
  let centers = 0;
  for (const { kind, farmDressing } of props) {
    if (CENTERPIECE_KINDS.has(kind)) centers += 1;
    if (!farmDressing) continue;
    const { plotId, role } = farmDressing;
    const roles = byPlot.get(plotId) ?? new Set<Role>();
    roles.add(role);
    byPlot.set(plotId, roles);
  }
  return { byPlot, centers };
};

const checkDressing: SettlementCheck = (s, village) => {
  const missing = Object.entries(village.placementReport?.props ?? {})
    .filter(([, n]) => n.requested >= MIN_KIND_REQUESTS && n.placed === 0)
    .map(([kind, n]) => `${s.name}:${kind}(0/${n.requested})`);
  const { byPlot, centers } = summarizeDressing(village.props);
  const bare = (village.farmPlots ?? [])
    .filter((plot) => !byPlot.get(plot.id)?.has(plot.cropKind))
    .map((plot) => `${s.name}.${plot.id}:bare_${plot.cropKind}`);
  return [...missing, ...bare, ...(centers > 1 ? [`${s.name}:${centers}_centerpieces`] : [])];
};

const settlementGate = (
  product: WorldProduct,
  id: VillageLifeGateId,
  check: SettlementCheck,
  ok: string,
  failed: string,
): VillageLifeGateResult =>
  toGate(
    id,
    product.settlements.flatMap((s) => (s.village ? check(s, s.village, product) : [])),
    ok,
    failed,
  );

const toGate = (
  id: VillageLifeGateId,
  targets: readonly string[],
  ok: string,
  failed: string,
): VillageLifeGateResult => ({
  id,
  passed: targets.length === 0,
  message: targets.length === 0 ? ok : `${failed}: ${targets.join(', ')}.`,
  targets,
});

/** Hard gates for a lived-in settlement: housed lots, honest bounds, dressed yards, drawn props. */
export const collectVillageLifeGates = (
  product: WorldProduct,
): readonly VillageLifeGateResult[] => [
  settlementGate(
    product,
    'lot_occupancy',
    checkOccupancy,
    `Every infilled settlement houses at least ${MIN_LOT_OCCUPANCY * 100}% of its building lots.`,
    'Too many vacant building lots',
  ),
  settlementGate(
    product,
    'unique_landmarks',
    checkLandmarks,
    'No landmark building is repeated as infill.',
    'Landmark(s) cloned onto infill lots',
  ),
  settlementGate(
    product,
    'authored_radius',
    checkRadius,
    'Every automatically placed building stands inside its authored radius.',
    'Automatically placed building(s) outside the authored radius',
  ),
  settlementGate(
    product,
    'settlement_dressing',
    checkDressing,
    'Every requested prop kind, crop and centerpiece is placed.',
    'Settlement dressing missing or duplicated',
  ),
  toGate(
    'drawn_prop_assets',
    listUndrawnAssets(product),
    'Every POI and scatter asset has world geometry.',
    'POI or scatter asset(s) with no world geometry, which are not drawn',
  ),
];
