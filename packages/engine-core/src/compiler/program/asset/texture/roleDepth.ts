import { relativeLuminance } from '../../../../textures/oklch';
import type { PaintGrid, TextureRegion } from './raster';

// Count only same-role, same-tone 2x2 patches inside one UV face. This
// excludes single texels, thin outlines and neighbours across chart seams.
function patch(grid: PaintGrid, i: number): number {
  const role = grid.values[i]!;
  if (!role || grid.roles[role]?.kind !== 'ramp') return 0;
  for (const j of [i + 1, i + grid.width, i + grid.width + 1]) {
    if (grid.values[j] !== role || grid.tones[j] !== grid.tones[i]) return 0;
  }
  return role;
}

function coherent(bins: Uint32Array, tone: number): boolean {
  const count = bins[5 + tone]!;
  return count > 0 && bins[tone]! / count > (count / bins[10]!) ** 3 + 0.04;
}

function supportedArea(grid: PaintGrid, roleId: number, bins: Uint32Array): number {
  const role = grid.roles[roleId];
  if (role?.kind !== 'ramp') return 0;
  const luma = role.tones.map(relativeLuminance);
  // Reject chance runs in binary or multi-tone speckle. Under independent
  // assignment, a sample of tone p has probability p³ of three matching peers.
  let support = 0;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      if (Math.abs(luma[b]! - luma[a]!) >= 0.035 && coherent(bins, a) && coherent(bins, b))
        support = Math.max(support, Math.min(bins[11 + a]!, bins[11 + b]!));
    }
  }
  return support;
}

function recordPatch(
  grid: PaintGrid,
  i: number,
  roles: Map<number, Uint32Array>,
  interior: boolean,
  covered: Uint8Array,
): void {
  const role = grid.values[i]!;
  if (!role || grid.roles[role]?.kind !== 'ramp') return;
  let bins = roles.get(role);
  if (!bins) {
    bins = new Uint32Array(16);
    roles.set(role, bins);
  }
  const tone = grid.tones[i]!;
  bins[5 + tone] = bins[5 + tone]! + 1;
  bins[10] = bins[10]! + 1;
  if (!interior || !patch(grid, i)) return;
  // Test coherence with patch origins, but count each covered texel once.
  bins[tone]!++;
  for (const j of [i, i + 1, i + grid.width, i + grid.width + 1]) {
    if (!covered[j]) bins[11 + tone]!++;
    covered[j] = 1;
  }
}

export function tonalArea(grid: PaintGrid, regions: readonly TextureRegion[]): number {
  const covered = new Uint8Array(grid.values.length);
  const roles = new Map<number, Uint32Array>();
  for (const region of regions) {
    for (let y = 0; y < region.height; y++) {
      for (let x = 0; x < region.width; x++) {
        recordPatch(
          grid,
          (y + region.y) * grid.width + x + region.x,
          roles,
          x + 1 < region.width && y + 1 < region.height,
          covered,
        );
      }
    }
  }
  let area = 0;
  for (const [role, bins] of roles) area += supportedArea(grid, role, bins);
  return area;
}
