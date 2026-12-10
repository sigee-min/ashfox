import type { SourceSpan } from '../../../project/source/contract';
import type { WorldTowerStackSpec } from '../../../project/world/contract';
import { WORLD_HEIGHT_LIMIT } from '../../../project/world/limits';
import { failWorldImport, failWorldLayout } from '../../../project/world/parseSpec';
import type {
  WorldCompiledPlacement,
  WorldPlacementStackLevel,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../contract';

/** Voxel rows one above-ground module occupies: its evaluated grid height, else its declared height. */
const moduleHeight = (ref: WorldStructureRef): number => ref.grid?.size[1] ?? ref.size[1];

/** Top Y of a podium relative to its frame (`y = 0`), accounting for subterranean `originY < 0`. */
const podiumTop = (ref: WorldStructureRef): number => moduleHeight(ref) + (ref.grid?.originY ?? 0);

const resolveModule = (
  name: string,
  structures: WorldStructureCatalog,
  tower: WorldTowerStackSpec,
  file: string,
): WorldStructureRef =>
  structures.get(name) ??
  failWorldImport(file, tower.span, 'resolved tower module import', name, [...structures.keys()]);

const assertSharedFootprint = (
  podium: WorldStructureRef,
  name: string,
  ref: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): void => {
  if (ref.size[0] === podium.size[0] && ref.size[2] === podium.size[2]) return;
  failWorldLayout(
    file,
    tower.span,
    `tower module footprint ${podium.size[0]}x${podium.size[2]} (podium)`,
    `${name} ${ref.size[0]}x${ref.size[2]}`,
  );
};

const assertAboveGroundModule = (
  name: string,
  ref: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): void => {
  const originY = ref.grid?.originY ?? 0;
  if (originY >= 0) return;
  failWorldLayout(
    file,
    tower.span,
    'above-ground tower module (originY >= 0)',
    `${name} originY=${originY}`,
  );
};

export interface ResolvedTowerStack {
  readonly levels: readonly WorldPlacementStackLevel[];
  readonly totalHeight: number;
  readonly file: string;
}

/**
 * Resolves a `tower` entry into its ordered module stack above the podium: `floors` repeats of
 * the shaft at the shaft's own height, then the crown. Every module must share the podium
 * footprint and shaft/crown modules must not extend below `y = 0`.
 */
export const resolveTowerStack = (
  tower: WorldTowerStackSpec,
  podium: WorldStructureRef,
  structures: WorldStructureCatalog,
  file: string,
): ResolvedTowerStack => {
  const shaft = resolveModule(tower.shaft, structures, tower, file);
  const crown = resolveModule(tower.crown, structures, tower, file);
  assertSharedFootprint(podium, tower.shaft, shaft, tower, file);
  assertSharedFootprint(podium, tower.crown, crown, tower, file);
  assertAboveGroundModule(tower.shaft, shaft, tower, file);
  assertAboveGroundModule(tower.crown, crown, tower, file);
  const levels: WorldPlacementStackLevel[] = [];
  let y = podiumTop(podium);
  for (let floor = 0; floor < tower.floors; floor += 1) {
    levels.push({ structure: shaft.id, yOffset: y });
    y += moduleHeight(shaft);
  }
  levels.push({ structure: crown.id, yOffset: y });
  y += moduleHeight(crown);
  return { levels, totalHeight: y, file };
};

/** Single authority for tower height limits: enforces placed top Y <= `WORLD_HEIGHT_LIMIT`. */
export const assertTowerHeight = (
  placementY: number,
  stackTotalHeight: number,
  span: SourceSpan,
  file: string,
): void => {
  const topY = placementY + stackTotalHeight;
  if (topY <= WORLD_HEIGHT_LIMIT) return;
  failWorldLayout(file, span, `tower height <= ${WORLD_HEIGHT_LIMIT}`, `${topY}`);
};

const stackModulePlacement = (
  p: WorldCompiledPlacement,
  level: WorldPlacementStackLevel,
  index: number,
): WorldCompiledPlacement => ({
  settlement: p.settlement,
  structure: level.structure,
  ...(p.role ? { role: p.role } : {}),
  alias: `${p.alias}/${index + 1}`,
  position: [p.position[0], p.position[1] + level.yOffset, p.position[2]],
  facingDeg: p.facingDeg,
  footprint: p.footprint,
  padElevation: p.padElevation,
  maxClearanceDelta: p.maxClearanceDelta,
  ...(p.parcelId ? { parcelId: p.parcelId } : {}),
});

const STACKED = new WeakMap<readonly WorldCompiledPlacement[], readonly WorldCompiledPlacement[]>();

/**
 * Every structure frame a settlement stamps: each placement followed by its tower modules, lifted
 * from the placement's final frame. Geometry consumers (voxels, colliders, trims, windows) read
 * this one expansion so a tower is exactly the sum of its module placements.
 */
export const stackedPlacements = (
  placements: readonly WorldCompiledPlacement[],
): readonly WorldCompiledPlacement[] => {
  const hit = STACKED.get(placements);
  if (hit) return hit;
  const out = placements.flatMap((p) =>
    p.stack ? [p, ...p.stack.map((level, i) => stackModulePlacement(p, level, i))] : [p],
  );
  STACKED.set(placements, out);
  return out;
};
