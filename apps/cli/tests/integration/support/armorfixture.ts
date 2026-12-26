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
type PlateAxis = 'x' | 'y' | 'z';
type PlateSpec = readonly [number, number, number, number, number, PlateAxis?];

const panelCube = (
  [x, y, z, uSpan, vSpan, axis = 'z']: PlateSpec,
  [du, dv, su, sv]: readonly [number, number, number, number],
  chart: string,
): string => {
  const at =
    axis === 'x'
      ? vector(x, y + dv, z + du)
      : axis === 'y'
        ? vector(x + du, y, z + dv)
        : vector(x + du, y + dv, z);
  const size =
    axis === 'x' ? vector(1, sv, su) : axis === 'y' ? vector(su, 1, sv) : vector(su, sv, 1);
  return `cube ${chart} { at = (${at}); size = (${size}); surface = k.${chart}; }`;
};

export const makeArmorPieceSrc = (
  name: string,
  rigName: string,
  slot: string,
  setId = 'test_set',
  plate: PlateSpec = [-4, -1, -4, 8, 7, 'z'],
) => {
  const [, , , w, h] = plate;
  const panes: readonly (readonly [number, number, number, number])[] = [
    [1, 1, w - 2, h - 2],
    [0, 0, w, 1],
    [0, 1, 1, h - 2],
    [w - 1, 1, 1, h - 2],
    [0, h - 1, w, 1],
  ];
  return `ashfox 1
model ${name} {
  import "std/model/armor/slots" as armor_slots;
  ${rigImport(rigName)}
 import "std/model/armor/cuirass" as armor;
  import "std/model/grain" as grains;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  surface steel: armor.CuirassSurface {
    material = double;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#8d96a6, #a7b1c2, #c2ccdd); }
      ${charts.map((chart) => `chart ${chart} { layout = box; fill = base; roughness = 0.45; metallic = 0.85; grain = grains.soft; }`).join(' ')}
    }
  }
  component Shell {
    requires rig s: armor_slots.ArmorPieceRig;
    requires surface k: armor.CuirassSurface;
    bind bone root to s.root;
    geometry {
      bone root { ${panes.map((pane, i) => panelCube(plate, pane, charts[i]!)).join(' ')} }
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
};

type Rig = 'BipedRig' | 'QuadrupedRig';

const clipSource = (rig: Rig, joint: string, motion: string, angle: number) => `
  motion ${motion} : ${rig === 'BipedRig' ? 'biped' : 'rig'}.${rig} {
    purpose = action; duration = 1s; fps = 24; loop = loop; rest_relative = true;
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
 motions = [walk = walk, ${second} = ${second}];
 preview turnaround { sheet = turnaround; size = (1024, 1024); }`;
  return human
    ? bipedSource('BipedSkeleton', name, motions)
    : quadrupedSource(name, 'quadruped', 'CanineBody', motions);
};
const slotFace = (rig: Rig, slot: string): readonly [PlateAxis, -1 | 1] => {
  if (rig === 'QuadrupedRig') {
    if (slot === 'armor_saddle') return ['y', 1];
    if (slot === 'armor_torso') return ['y', -1];
    if (slot === 'armor_leg_fl' || slot === 'armor_leg_bl') return ['x', -1];
    if (slot === 'armor_leg_fr' || slot === 'armor_leg_br') return ['x', 1];
    return ['z', -1];
  }
  return ['z', slot === 'armor_back' ? 1 : -1];
};

const derivePlate = (
  rig: Rig,
  slot: string,
  low: readonly number[],
  high: readonly number[],
): PlateSpec => {
  const [axis, sign] = slotFace(rig, slot);
  const nIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  const [uIdx, vIdx] = axis === 'x' ? [2, 1] : axis === 'y' ? [0, 2] : [0, 1];
  const nCoord = sign > 0 ? high[nIdx]! + 0.625 : low[nIdx]! - 1.625;
  const origin: [number, number, number] = [0, 0, 0];
  origin[nIdx] = nCoord;
  origin[uIdx] = low[uIdx]! - 0.15;
  origin[vIdx] = low[vIdx]! - 0.15;
  return [
    origin[0],
    origin[1],
    origin[2],
    Math.max(3, Math.ceil(high[uIdx]! - low[uIdx]!)),
    Math.max(3, Math.ceil(high[vIdx]! - low[vIdx]!)),
    axis,
  ];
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
    slots[slot] = write(
      id,
      makeArmorPieceSrc(id, rig, slot, setId, derivePlate(rig, slot, low, high)),
    );
  }
  return { host, slots };
};
