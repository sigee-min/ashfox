import { GAME_WIRE_LIMITS } from '../../../../../../library/sdk/spec/gameManifest';
import { expressionSlotName, isSecondFrame } from '../../../../model/expression';
import type { SceneNode } from '../../../../model';
import { BYTES_PER_RGBA16F, TEXELS_PER_BONE, type CrowdBatLayout } from './crowdLayout';
import { float32ToFloat16 } from './float16';

// Variants of one panel have the same bind and parent. At a switch the
// incoming joint therefore supplies the outgoing joint's uncollapsed pose.
export const panelGroups = (ids: readonly string[], nodes: ReadonlyMap<string, SceneNode>) => {
  const groups = new Map<string, number[]>();
  ids.forEach((id, index) => {
    const node = nodes.get(id);
    if (!node) return;
    const slot = expressionSlotName(node);
    if (slot === null) return;
    const key = JSON.stringify([slot, isSecondFrame(node)]);
    const group = groups.get(key) ?? [];
    group.push(index);
    groups.set(key, group);
  });
  return [...groups.values()].filter((group) => group.length > 1);
};

const visible = (view: DataView, offset: number) =>
  view.getUint16(offset, true) !== 0 ||
  view.getUint16(offset + 2, true) !== 0 ||
  view.getUint16(offset + 4, true) !== 0;

// After the affine rows, pack one texel per panel per absolute frame.
// The final row maps each bone to its panel's first texel. The 64 MiB
// budget caps addresses at 23 bits, exact in three normalized base-256 digits.
export const writePanelLookup = (
  binary: Uint8Array,
  layout: CrowdBatLayout,
  groups: readonly (readonly number[])[],
) => {
  if (!groups.length) return;
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const { width, height, affineRows: frames } = layout;
  const digit = (value: number) => float32ToFloat16((value & 255) / 256);
  for (const [index, group] of groups.entries()) {
    const base = (width + index) * frames;
    for (const bone of group) {
      const offset = ((height - 1) * width + bone * TEXELS_PER_BONE) * BYTES_PER_RGBA16F;
      view.setUint16(offset, digit(base), true);
      view.setUint16(offset + 2, digit(base >> 8), true);
      view.setUint16(offset + 4, float32ToFloat16(-GAME_WIRE_LIMITS.crowdBatVersion), true);
      view.setUint16(offset + 6, digit(base >> 16), true);
    }
    for (let frame = 0; frame < frames; frame++) {
      const row = frame * width;
      const active = group.find((bone) =>
        visible(view, (row + bone * TEXELS_PER_BONE) * BYTES_PER_RGBA16F),
      );
      if (active === undefined) continue;
      const offset = (base + frame) * BYTES_PER_RGBA16F;
      view.setUint16(offset, digit(active), true);
      view.setUint16(offset + 2, digit(active >> 8), true);
      view.setUint16(offset + 4, float32ToFloat16(1), true);
    }
  }
};
