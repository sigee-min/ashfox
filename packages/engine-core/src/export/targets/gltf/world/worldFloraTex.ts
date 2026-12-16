import {
  FLORA_ATLAS_PX,
  FLORA_CELL_GUTTER_PX,
  FLORA_CELL_STRIDE_PX,
  FLORA_CELL_PX,
  standardFloraCellIds,
  FLORA_ATLAS_COLS,
  type FloraCellId,
} from '../../../../project/directory/worldFlora';
import { compileWorkspaceSprite } from '../../../../compiler/directory/spriteProducts';
import { createFloraAtlasBuilder, floraSlot } from './floraAtlas';

export { FLORA_CELL_PX, FLORA_ATLAS_PX, FLORA_CELL_GUTTER_PX, FLORA_CELL_STRIDE_PX };

/** Deterministic 512x512 RGBA native 64x64 SDF ground flora atlas (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = createFloraAtlasBuilder(compileWorkspaceSprite);

const UV_EPS = 0.125 / FLORA_ATLAS_PX;

const slots = Array.from({ length: FLORA_ATLAS_COLS ** 2 }, (_, i) => floraSlot('', i)).map(
  (slot) =>
    [
      (slot.x + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
      (slot.y + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
      (slot.x + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
      (slot.y + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
    ] as const,
);
export const floraCellUvRect = (id: FloraCellId | number) => {
  const uv = slots[typeof id === 'number' ? id : standardFloraCellIds().indexOf(id)];
  if (!uv) throw new Error(`Unknown flora cell ${id}`);
  return uv;
};
