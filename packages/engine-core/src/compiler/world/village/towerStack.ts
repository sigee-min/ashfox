import type { WorldTowerStackSpec } from '../../../project/world/contract';
import { WORLD_HEIGHT_LIMIT } from '../../../project/world/limits';
import { failWorldImport, failWorldLayout } from '../../../project/world/parseSpec';
import type {
  WorldCompiledPlacement,
  WorldPlacementStackLevel,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../contract';

/** Voxel rows one module occupies: its evaluated grid height, else its declared height. */
const moduleHeight = (ref: WorldStructureRef): number => ref.grid?.size[1] ?? ref.size[1];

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

/**
 * Resolves a `tower` entry into its ordered module stack above the podium: `floors` repeats of
 * the shaft at the shaft's own height, then the crown. Every module must share the podium
 * footprint and the whole stack must fit under `WORLD_HEIGHT_LIMIT`, else the compile fails
 * closed at the tower's source span.
 */
export const resolveTowerStack = (
  tower: WorldTowerStackSpec,
  podium: WorldStructureRef,
  structures: WorldStructureCatalog,
  file: string,
): readonly WorldPlacementStackLevel[] => {
  const shaft = resolveModule(tower.shaft, structures, tower, file);
  const crown = resolveModule(tower.crown, structures, tower, file);
  assertSharedFootprint(podium, tower.shaft, shaft, tower, file);
  assertSharedFootprint(podium, tower.crown, crown, tower, file);
  const levels: WorldPlacementStackLevel[] = [];
  let y = moduleHeight(podium);
  for (let floor = 0; floor < tower.floors; floor += 1) {
    levels.push({ structure: shaft.id, yOffset: y });
    y += moduleHeight(shaft);
  }
  levels.push({ structure: crown.id, yOffset: y });
  y += moduleHeight(crown);
  if (y > WORLD_HEIGHT_LIMIT) {
    failWorldLayout(file, tower.span, `tower height <= ${WORLD_HEIGHT_LIMIT}`, `${y}`);
  }
  return levels;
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
