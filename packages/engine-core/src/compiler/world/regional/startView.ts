/**
 * The view of a plaza from a street that enters it: a public cell of that street about one plaza
 * length from the middle, with no building in the line of sight, else the next street.
 */
import { compareText } from '@ashfox/internal-contracts';
import type { WalkCell } from '../access';
import type { PublicCell } from '../frontage';
import type { PlacedStructure } from './types';

export interface PlazaView {
  readonly eye: WalkCell;
  readonly middle: WalkCell;
}

export const plazaView = (
  cells: readonly PublicCell[],
  structures: readonly Pick<PlacedStructure, 'footprint'>[],
  plaza: string,
  paths: readonly string[],
): PlazaView | undefined => {
  const square = cells.filter((c) => c.surface === 'plaza' && c.routeIds.includes(plaza));
  if (square.length === 0) return undefined;
  const mean = (axis: 'x' | 'z') => square.reduce((sum, c) => sum + c[axis], 0) / square.length;
  const [x, z] = [mean('x'), mean('z')];
  const off = (c: WalkCell) => Math.hypot(c.x - x, c.z - z);
  const middle = square.reduce((a, b) => (off(b) < off(a) ? b : a));
  const built = (px: number, pz: number) =>
    structures.some(
      ({ footprint: f }) => px >= f.minX && px <= f.maxX && pz >= f.minZ && pz <= f.maxZ,
    );
  const clear = (eye: WalkCell) => {
    const steps = Math.ceil(off(eye) * 2);
    for (let i = 1; i < steps; i += 1) {
      const at = i / steps;
      const px = Math.round(eye.x + (middle.x - eye.x) * at);
      if (built(px, Math.round(eye.z + (middle.z - eye.z) * at))) return false;
    }
    return true;
  };
  // Nearest one plaza length from the middle first.
  const stand = Math.sqrt(square.length);
  const nearest = (among: readonly PublicCell[]) =>
    [...among].sort(
      (a, b) => Math.abs(off(a) - stand) - Math.abs(off(b) - stand) || a.x - b.x || a.z - b.z,
    );
  const rank = (id: string) => (paths.includes(id) ? paths.indexOf(id) : paths.length);
  const entering = [...new Set(square.flatMap((c) => c.routeIds))]
    .filter((id) => id !== plaza)
    .sort((a, b) => rank(a) - rank(b) || compareText(a, b));
  const streets = entering.map((id) =>
    nearest(cells.filter((c) => c.surface !== 'plaza' && c.routeIds.includes(id))),
  );
  // Without a clear street the eye stands on the plaza, as far from its middle as it goes.
  const eye =
    streets.map((street) => street[0]).find((cell) => cell && clear(cell)) ??
    streets.flat().find(clear) ??
    [...square].sort((a, b) => off(b) - off(a) || a.x - b.x || a.z - b.z).find(clear)!;
  return { eye, middle };
};
