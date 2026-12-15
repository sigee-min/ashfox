import type { Xz } from '../village/contract';
import type { PropPose } from '../village/propSite';
import type { Request } from './kits';
type Cells = Iterable<PropPose>;

function* available(cells: Iterator<PropPose>, used: readonly Xz[], gap: number) {
  for (let step = cells.next(); !step.done; step = cells.next()) {
    const [x, z] = step.value.at;
    if (!gap || used.every(([a, b]) => Math.hypot(x - a, z - b) >= gap)) yield step.value;
  }
}

/** A site shares one count and one spacing check across all candidate groups. */
export const solveSite = (item: Request, used: Xz[] = []) => {
  let remaining = item.count?.[0] ?? Infinity;
  const gap = item.spacing ?? 0;
  return (
    poses: Cells,
    place: (available: Cells, index: number) => PropPose | null,
    repeats = 1,
  ) => {
    const cells = poses[Symbol.iterator]();
    let placed = 0;
    while (remaining && placed < repeats) {
      const pose = place(available(cells, used, gap), placed);
      if (!pose) break;
      if (gap) used.push(pose.at);
      placed++;
      remaining--;
    }
    return placed;
  };
};
