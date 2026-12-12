import type { SourceSpan } from "../../../project/source/contract";
import type { WorldTowerStackSpec } from "../../../project/world/contract";
import { WORLD_HEIGHT_LIMIT } from "../../../project/world/limits";
import {
  failWorldImport,
  failWorldLayout,
} from "../../../project/world/parseSpec";
import type {
  WorldCompiledPlacement,
  WorldStructureCatalog,
  WorldStructureRef,
} from "../contract";
import type {
  WorldPlacementStackFrame,
  WorldPlacementStackLevel,
} from "../contractTowerStack";
import { placementWorldDirection } from "../footprint";

/** Voxel rows one above-ground module occupies: its evaluated grid height, else its declared height. */
const moduleHeight = (ref: WorldStructureRef): number =>
  ref.grid?.size[1] ?? ref.size[1];

/** Top Y of a podium relative to its frame (`y = 0`), accounting for subterranean `originY < 0`. */
const structureTop = (ref: WorldStructureRef): number =>
  moduleHeight(ref) + (ref.grid?.originY ?? 0);

const resolveModule = (
  name: string,
  structures: WorldStructureCatalog,
  tower: WorldTowerStackSpec,
  file: string,
): WorldStructureRef =>
  structures.get(name) ??
  failWorldImport(file, tower.span, "resolved tower module import", name, [
    ...structures.keys(),
  ]);

const footprintMismatch = (
  file: string,
  tower: WorldTowerStackSpec,
  expected: string,
  actual: string,
): never => failWorldLayout(file, tower.span, expected, actual);

/** Crown and every shaft repeat share exactly one footprint. */
const assertSharedFootprint = (
  shaft: WorldStructureRef,
  name: string,
  ref: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): void => {
  if (ref.size[0] === shaft.size[0] && ref.size[2] === shaft.size[2]) return;
  footprintMismatch(
    file,
    tower,
    `tower module footprint ${shaft.size[0]}x${shaft.size[2]} (shaft)`,
    `${name} ${ref.size[0]}x${ref.size[2]}`,
  );
};

/**
 * The podium has the shaft's depth and may be wider along its width axis; an explicit integer
 * `anchor` then places the shaft inside it. Returns the shaft/crown frame on the podium.
 */
const podiumStackFrame = (
  podium: WorldStructureRef,
  shaft: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): WorldPlacementStackFrame => {
  const [pw, , pd] = podium.size;
  const [sw, , sd] = shaft.size;
  if (pd !== sd || pw < sw) {
    footprintMismatch(
      file,
      tower,
      `podium ${pw}x${pd} containing shaft`,
      `shaft ${sw}x${sd}`,
    );
  }
  const anchor = tower.anchor ?? (pw === sw ? 0 : undefined);
  if (
    anchor === undefined ||
    !Number.isInteger(anchor) ||
    anchor < 0 ||
    anchor + sw > pw
  ) {
    footprintMismatch(
      file,
      tower,
      `integer tower anchor in 0..${pw - sw} (podium ${pw} wide, shaft ${sw})`,
      `${anchor ?? "missing"}`,
    );
  }
  return { offsetX: anchor! + sw / 2 - pw / 2, footprint: [sw, sd] };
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
    "above-ground tower module (originY >= 0)",
    `${name} originY=${originY}`,
  );
};

export interface ResolvedTowerStack {
  readonly levels: readonly WorldPlacementStackLevel[];
  readonly totalHeight: number;
  readonly frame: WorldPlacementStackFrame;
  readonly file: string;
}

/**
 * Resolves a `tower` entry into its ordered module stack above the podium: `floors` repeats of
 * the shaft at the shaft's own height, then the crown. Shaft and crown share one footprint the
 * podium contains (same depth, anchored along its width); they must not extend below `y = 0`.
 */
export const resolveTowerStack = (
  tower: WorldTowerStackSpec,
  podium: WorldStructureRef,
  structures: WorldStructureCatalog,
  file: string,
): ResolvedTowerStack => {
  const shaft = resolveModule(tower.shaft, structures, tower, file);
  const crown = resolveModule(tower.crown, structures, tower, file);
  const frame = podiumStackFrame(podium, shaft, tower, file);
  assertSharedFootprint(shaft, tower.crown, crown, tower, file);
  assertAboveGroundModule(tower.shaft, shaft, tower, file);
  assertAboveGroundModule(tower.crown, crown, tower, file);
  const levels: WorldPlacementStackLevel[] = [];
  let y = structureTop(podium);
  for (let floor = 0; floor < tower.floors; floor += 1) {
    levels.push({ structure: shaft.id, yOffset: y });
    y += moduleHeight(shaft);
  }
  const top = { structure: crown.id, yOffset: y };
  levels.push(top);
  return { levels, totalHeight: levelTop(top, crown), frame, file };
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
  failWorldLayout(
    file,
    span,
    `tower height <= ${WORLD_HEIGHT_LIMIT}`,
    `${topY}`,
  );
};

const levelTop = (
  level: WorldPlacementStackLevel,
  ref: WorldStructureRef,
): number => level.yOffset + moduleHeight(ref);

type Structures = Readonly<Record<string, WorldStructureRef>>;

/** Metres above the placement frame, independent of terrain and authored vertical offsets. */
export const placementHeight = (
  p: Pick<WorldCompiledPlacement, "structure" | "stack">,
  structures: Structures,
): number => {
  const top = p.stack?.levels.at(-1);
  if (p.stack && !top) throw new Error("Empty placement stack");
  const id = top?.structure ?? p.structure;
  const ref = structures[id];
  if (!ref) throw new Error(`Missing height for structure ${id}`);
  return top ? levelTop(top, ref) : structureTop(ref);
};

export const placementRoofY = (
  p: WorldCompiledPlacement,
  structures: Structures,
): number => p.position[1] + placementHeight(p, structures);

const stackModulePlacement = (
  p: WorldCompiledPlacement,
  frame: WorldPlacementStackFrame,
  level: WorldPlacementStackLevel,
  index: number,
): WorldCompiledPlacement => {
  const [dx, , dz] = placementWorldDirection(p, [frame.offsetX, 0, 0]);
  return {
    settlement: p.settlement,
    structure: level.structure,
    ...(p.role ? { role: p.role } : {}),
    alias: `${p.alias}/${index + 1}`,
    position: [
      p.position[0] + dx,
      p.position[1] + level.yOffset,
      p.position[2] + dz,
    ],
    facingDeg: p.facingDeg,
    footprint: frame.footprint,
    padElevation: p.padElevation,
    maxClearanceDelta: p.maxClearanceDelta,
    ...(p.parcelId ? { parcelId: p.parcelId } : {}),
  };
};

const STACKED = new WeakMap<
  readonly WorldCompiledPlacement[],
  readonly WorldCompiledPlacement[]
>();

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
  const out = placements.flatMap((p) => {
    const { stack } = p;
    return stack
      ? [
          p,
          ...stack.levels.map((level, i) =>
            stackModulePlacement(p, stack.frame, level, i),
          ),
        ]
      : [p];
  });
  STACKED.set(placements, out);
  return out;
};
