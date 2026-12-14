import { type MeshCtx } from './batch';
import { type ShapeLookup } from './greedyMask';
import { shapeBoxSpecs, shapeRecipeRequirements } from './shapes';

import { resolveStructureTrimProfile, resolveTrimProfileAt } from '../trim/roomTrim';
import { isNearEnclosedRoom } from '../weather/vertexWeather';

// A palette index fixes the descriptor, solved connections and facing for this mesh.
// Keep the two glow states separate so trim tile strings need no composite key.
export const createShapeLookup = (
  { grid, descriptors, parsedStates }: Pick<MeshCtx, 'grid' | 'descriptors' | 'parsedStates'>,
  baseProfile: ReturnType<typeof resolveStructureTrimProfile>,
): ShapeLookup => {
  type Variants = Map<string, ReturnType<ShapeLookup>>;
  const lit: Variants[] = [],
    unlit: Variants[] = [];
  return (v, x, y, z) => {
    const desc = descriptors[v]!;
    const req = shapeRecipeRequirements(desc);
    const glow = req.needsGlow && isNearEnclosedRoom(grid, x, y, z);
    const trim = req.needsTrim ? resolveTrimProfileAt(grid, x, y, z, baseProfile).mullionTile : '';
    const palette = glow ? lit : unlit;
    const variants = (palette[v] ??= new Map<string, ReturnType<ShapeLookup>>());
    const hit = variants.get(trim);
    if (hit) return hit;
    const { parsed, facing } = parsedStates[v]!;
    const boxes = shapeBoxSpecs(desc, parsed, facing, glow, trim);
    variants.set(trim, boxes);
    return boxes;
  };
};
