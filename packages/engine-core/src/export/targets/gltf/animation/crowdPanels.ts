import { expressionSlotName, isSecondFrame } from '../../../../model/expression';
import type { SceneNode } from '../../../../model';
import { BYTES_PER_RGBA16F, TEXELS_PER_BONE, type CrowdBatLayout } from './crowdLayout';
import { float32ToFloat16 } from './float16';

// Variants of one panel have the same bind and parent. At a switch the
// incoming joint therefore supplies the outgoing joint's uncollapsed pose.
export const panelLinks = (ids: readonly string[], nodes: ReadonlyMap<string, SceneNode>) => {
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
  const links = new Map<number, number>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.forEach((bone, i) => links.set(bone, group[(i + 1) % group.length]!));
  }
  return links;
};

// One trailing row outside the clip ranges links sibling joints in a ring.
// Split the index into two base-128 digits for exact normalized half floats.
export const writePanelLinks = (
  binary: Uint8Array,
  layout: CrowdBatLayout,
  links: ReadonlyMap<number, number>,
) => {
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  for (const [bone, next] of links) {
    const offset =
      ((layout.height - 1) * layout.width + bone * TEXELS_PER_BONE) * BYTES_PER_RGBA16F;
    view.setUint16(offset + 4, float32ToFloat16(-1), true);
    view.setUint16(offset, float32ToFloat16((next % 128) / 128), true);
    view.setUint16(offset + 2, float32ToFloat16(Math.floor(next / 128) / 128), true);
  }
};
