import {
  hostImport,
  ARMOR_RIG_SLOTS,
} from '../../../../../packages/engine-core/tests/support/armor';
import {
  smallFace,
  smallHead,
  eyePalette,
} from '../../../../../packages/engine-core/tests/support/eyes';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import fs from 'node:fs';
import path from 'node:path';

export const makeArmorPieceSrc = (
  name: string,
  rigName: string,
  slot: string,
  setId = 'test_set',
  bounds = 'origin = (-4u, -1u, -4u); size = (8u, 7u, 8u);',
) => `ashfox 1
model ${name} {
  import "std/model/armor/slots" as armor_slots;
  ${hostImport(rigName)}
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  resource S : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
  surface steel: S {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#8d96a6, #a7b1c2, #c2ccdd); }
      chart plate { layout = box; fill = base; roughness = 0.45; metallic = 0.85; grain = soft; }
    }
  }
  component Shell {
    requires rig s: armor_slots.ArmorPieceRig;
    requires surface k: S;
    bind bone root to s.root;
    geometry {
      bone root { cube shell { ${bounds} surface = k.plate; } }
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

type Rig = keyof typeof ARMOR_RIG_SLOTS;

const clipSource = (rig: Rig, joint: string, motion: string, angle: number) => `
  motion ${motion} : rig.${rig} {
    duration = 1s; fps = 24; loop = loop; rest_relative = true;
    track ${joint}.rotation {
      key 0s = (0deg, 0deg, 0deg) smooth;
      key 0.5s = (${angle}deg, 0deg, 0deg) smooth;
      key 1s = (0deg, 0deg, 0deg) smooth;
    }
  }
  preview ${motion}_flipbook { sheet = flipbook; clip = "${motion}"; width = 512; height = 512; }
`;

// Each distinct socket joint carries a two-unit reference cube for the clearance rays.
const hostSource = (rig: Rig, name: string, corners = new Map<string, string>()) => {
  const joints = [...new Set(Object.values(ARMOR_RIG_SLOTS[rig]))];
  const kind = rig === 'BipedRig' ? 'Biped' : 'Quadruped';
  const second = kind === 'Biped' ? 'reach' : 'gallop';
  return `ashfox 1
model ${name} {
  import "std/model/rig/${kind.toLowerCase()}" as rig;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = rig.${kind}Skeleton;
  resource S : surface_contract { chart portrait { layout = box; coverage = opaque; } chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin: S {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { ${eyePalette} bg = #181a1f; tone = (#872b21, #c44928, #fc8941); }
      ${smallFace} ${smallHead}
      chart body { layout = box; fill = tone; roughness = 0.85; grain = soft; }
    }
  }
  component Body {
    requires rig s: rig.${rig};
    requires surface k: S;
    ${joints.map((j) => `bind bone ${j} to s.${j};`).join(' ')}
    geometry {
      ${joints.map((j, i) => `bone ${j} { cube ref_${j} { origin = (${corners.get(j) ?? `-1u,${3 * i}u,-1u`}); size = (2u,2u,2u); surface = k.${j === 'head' ? 'portrait' : 'body'}; } }`).join(' ')}
    }
  }
  use body : Body { s = rig.${rig}; k = skin; }
  ${clipSource(rig, 'spine', 'walk', 15)}
  ${clipSource(rig, 'chest', second, -25)}
  motions = [walk, ${second}];
  preview turnaround { sheet = turnaround; width = 1024; height = 1024; }
}`;
};

export const writeArmorFixture = (dir: string, rig: Rig, setId: string) => {
  const write = (name: string, source: string) => {
    const file = path.join(dir, name + '.ashfox');
    fs.writeFileSync(file, source);
    return file;
  };
  const name = setId + '_host';
  const host = write(name, hostSource(rig, name));
  const { document } = prepare(sealObservation({ file: host }));
  if (!document) throw new Error('Missing host geometry');
  const corners = new Map<string, string>();
  for (const node of Object.values(document.scene.nodes)) {
    if (node.kind !== 'bone') continue;
    const corner = node.transform.pivot
      .map((value) => `${Number((value - 1).toFixed(5))}u`)
      .join(',');
    corners.set(node.name, corner);
  }
  fs.writeFileSync(host, hostSource(rig, name, corners));
  const slots: Record<string, string> = {};
  for (const slot of Object.keys(ARMOR_RIG_SLOTS[rig])) {
    const id = setId + '_' + slot;
    // Separate front and back plates for sockets sharing a joint.
    const z = slot === 'armor_back' || slot === 'armor_saddle' ? '1.25' : '-2.25';
    const bounds = `origin = (-1u,-1u,${z}u); size = (2u,2u,1u);`;
    slots[slot] = write(id, makeArmorPieceSrc(id, rig, slot, setId, bounds));
  }
  return { host, slots };
};
