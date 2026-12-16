import {
  rigImport,
  bipedSource,
  quadrupedSource,
} from '../../../../../packages/engine-core/tests/support/actors';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import fs from 'node:fs';
import path from 'node:path';

const charts = ['breastplate', 'trim', 'strap', 'pauldron', 'rim'];
const vector = (...v: number[]) => v.map((x) => Number(x.toFixed(4)) + 'u').join(',');
export const makeArmorPieceSrc = (
  name: string,
  rigName: string,
  slot: string,
  setId = 'test_set',
  [x, y, z, w, h]: readonly [number, number, number, number, number] = [-4, -1, -4, 8, 7],
) => `ashfox 1
model ${name} {
  import "std/model/armor/slots" as armor_slots;
  ${rigImport(rigName)}
 import "std/model/armor/cuirass" as armor;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  surface steel: armor.CuirassSurface {
    material = double;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#8d96a6, #a7b1c2, #c2ccdd); }
      ${charts.map((chart) => `chart ${chart} { layout = box; fill = base; roughness = 0.45; metallic = 0.85; grain = soft; }`).join(' ')}
    }
  }
  component Shell {
    requires rig s: armor_slots.ArmorPieceRig;
    requires surface k: armor.CuirassSurface;
    bind bone root to s.root;
    geometry {
      bone root { ${[
        [1, 1, w - 2, h - 2],
        [0, 0, w, 1],
        [0, 1, 1, h - 2],
        [w - 1, 1, 1, h - 2],
        [0, h - 1, w, 1],
      ]
        .map(
          ([dx, dy, width, height], i) =>
            `cube ${charts[i]} { at = (${vector(x + dx!, y + dy!, z)}); size = (${vector(width!, height!, 1)}); surface = k.${charts[i]}; }`,
        )
        .join(' ')} }
    }
  }
  use shell : Shell { s = armor_slots.ArmorPieceRig; k = steel; }
  meta piece : std.ArmorPieceMeta {
    rig = "${rigName}";
    slot = "${slot}";
    clearance_u = 0.5;
    set_id = "${setId}";
  }
}`;

type Rig = 'BipedRig' | 'QuadrupedRig';

const clipSource = (rig: Rig, joint: string, motion: string, angle: number) => `
  motion ${motion} : ${rig === 'BipedRig' ? 'biped' : 'rig'}.${rig} {
    duration = 1s; fps = 24; loop = loop; rest_relative = true;
    track ${joint}.rotation {
      key 0s = (0deg, 0deg, 0deg) smooth;
      key 0.5s = (${angle}deg, 0deg, 0deg) smooth;
      key 1s = (0deg, 0deg, 0deg) smooth;
    }
  }
  preview ${motion}_flipbook { sheet = flipbook; clip = "${motion}"; size = (512, 512); }
`;

const hostSource = (rig: Rig, name: string) => {
  const human = rig === 'BipedRig';
  const second = human ? 'reach' : 'gallop';
  const motions = `
 ${clipSource(rig, 'spine', 'walk', 15)}
 ${clipSource(rig, 'chest', second, -25)}
 motions = [walk,${second}];
 preview turnaround { sheet = turnaround; size = (1024, 1024); }`;
  return human
    ? bipedSource('BipedSkeleton', name, motions)
    : quadrupedSource(name, 'quadruped', 'CanineBody', motions);
};
export const writeArmorFixture = (dir: string, rig: Rig, setId: string) => {
  const write = (name: string, source: string) => {
    const file = path.join(dir, name + '.ashfox');
    fs.writeFileSync(file, source);
    return file;
  };
  const name = setId + '_host';
  const host = write(name, hostSource(rig, name));
  const { document, product } = prepare(sealObservation({ file: host }));
  if (!document || product?.kind !== 'model' || !product.telemetry?.rigSockets)
    throw new Error('Missing host geometry');
  const slots: Record<string, string> = {};
  const nodes = Object.values(document.scene.nodes);
  for (const { id: slot, jointId } of product.telemetry.rigSockets) {
    if (!slot.startsWith('armor_')) continue;
    const id = setId + '_' + slot;
    const joint = nodes.find((n) => n.kind === 'bone' && n.name === jointId)!;
    const parts = nodes.flatMap((n) =>
      n.parentId === joint.id && 'bounds' in n && n.bounds ? [n.bounds] : [],
    );
    if (!parts.length) throw new Error('Missing geometry for ' + jointId);
    const low = joint.transform.pivot.map((v, i) => Math.min(...parts.map((p) => p.from[i]!)) - v);
    const high = joint.transform.pivot.map((v, i) => Math.max(...parts.map((p) => p.to[i]!)) - v);
    const z = slot === 'armor_back' || slot === 'armor_saddle' ? high[2]! + 0.625 : low[2]! - 1.625;
    const bounds = [
      low[0]! - 0.15,
      low[1]! - 0.15,
      z,
      Math.max(3, Math.ceil(high[0]! - low[0]!)),
      Math.max(3, Math.ceil(high[1]! - low[1]!)),
    ] as const;
    slots[slot] = write(id, makeArmorPieceSrc(id, rig, slot, setId, bounds));
  }
  return { host, slots };
};
