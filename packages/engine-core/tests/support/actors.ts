import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from './camera';
import { loadStdLibsCached } from './stdlibs';

import { parseAssetSource } from '../../src/project/program/asset/parse';
export const rigImport = (rig: string) => {
  const spec = 'std/model/rig/' + rig.replace(/Rig$/u, '').toLowerCase();
  return loadStdLibsCached().has(spec) ? `import "${spec}" as host;` : '';
};
export const armorJoints = (name: 'biped' | 'quadruped') => {
  const spec = 'std/model/rig/' + name;
  const { unit, diagnostics } = parseAssetSource(loadStdLibsCached().get(spec)!, spec);
  assert.ok(unit, JSON.stringify(diagnostics));
  const rig = unit.declarations.find((d) => d.kind === 'rig-contract');
  assert.ok(rig);
  return Object.fromEntries(
    rig.sockets
      .filter((s) => s.contract.segments.at(-1) === 'ArmorSlot')
      .map((s) => [s.id, s.joint.segments.join('.')]),
  );
};
const finishes: Record<string, string> = {
  belt: 'leather',
  boot: 'leather',
  boot_cuff: 'leather',
  brow: 'skin',
  jaw: 'skin',
  upper_arm: 'cloth',
  chest: 'fur',
  chest_detail: 'fur',
  ear: 'fur',
  pelvis: 'fur',
  shin: 'fur',
  thigh: 'fur',
};
export const bipedSource = (
  skelName: string,
  name = skelName.toLowerCase(),
  motions?: string,
) => `ashfox 1
model ${name} {
  import "std/core/material/finish" as finish;
  import "std/model/rig/biped" as biped; import "std/model/anatomy/human_body" as body_kit;
${
  motions
    ? ''
    : `  import "std/model/motion/humanoid/lifecycle" as life; import "std/model/motion/humanoid/locomotion" as move;
  import "std/model/motion/humanoid/onehand_melee" as m1; import "std/model/motion/humanoid/twohand_melee" as m2;
  import "std/model/motion/humanoid/bow" as mb; import "std/model/motion/humanoid/crossbow" as mx;
  import "std/model/motion/humanoid/staff" as ms; import "std/model/motion/humanoid/shield" as msh;`
}
  settings { density = 16; forward = north; profile = creature; } skeleton = biped.${skelName};
  ${motions ?? 'motions = [life.biped_death_front, life.biped_death_back,move.biped_sprint,move.biped_walk,m1.onehand_idle, m2.twohand_idle, mb.biped_bow_aim_hold, mx.biped_crossbow_aim, ms.staff_idle, msh.shield_block_hold];'}
  surface skin: body_kit.HumanBodySurface {
    material = double;
    texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #22262e; tone = (#444c5c, #748096, #adb8cf); } ${['pelvis', 'belt', 'waist', 'chest', 'chest_detail', 'shoulder', 'neck', 'head', 'jaw', 'brow', 'ear', 'upper_arm', 'forearm', 'hand', 'thumb', 'thigh', 'shin', 'boot_cuff', 'boot', 'sole'].map((c) => `chart ${c}${finishes[c] ? ':finish.' + finishes[c] + '_finish' : ''} { layout = box; paint_key = actor__${c}; fill = tone; }`).join(' ')} }
  }
  surface face_s: body_kit.HumanFaceSurface {
    material = cutout;
    texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 0; palette { void = #000000; tone = (#444c5c, #748096, #adb8cf); ink = ramp(#1b2530, cool); } ${['neutral', 'blink', 'happy', 'angry', 'hurt'].map((c) => `chart ${c} { layout = flat; paint_key = actor__${c}; fill = tone; pattern border { paint = ink; width = 1px; edges = top; } mask { rect full { at = (0px, 0px); size = (6px, 4px); } } }`).join(' ')} }
  }
  use body : body_kit.HumanBody { skeleton = biped.BipedRig; skin = skin; face_surf = face_s; }
}`;

export const quadrupedSource = (
  name: string,
  kit: string,
  component: string,
  motions?: string,
) => `ashfox 1
model ${name} {
 import "std/model/rig/quadruped" as rig;
 import "std/model/anatomy/quadruped_body" as coat;
 ${kit === 'quadruped' ? '' : `import "std/model/anatomy/${kit}_body" as build;`}
${motions ? '' : ` import "std/model/motion/quadruped" as moves;`}
 settings { density = 16; forward = north; profile = creature; }
 skeleton = rig.QuadrupedSkeleton;
 ${motions ?? 'motions = [moves.quad_walk,moves.quad_trot,moves.quad_run,moves.quad_bite,moves.quad_death];'}
 use body : ${kit === 'quadruped' ? 'coat' : 'build'}.${component} { skeleton = rig.QuadrupedRig; skin = coat.wolf_coat; }
}`;

const sources = {
  bipedskeleton: bipedSource('BipedSkeleton'),
  goblinbipedskeleton: bipedSource('GoblinBipedSkeleton'),
  stride: quadrupedSource('stride', 'quadruped', 'CanineBody'),
  stalk: quadrupedSource('stalk', 'feline', 'FelineBody'),
  lumber: quadrupedSource('lumber', 'heavy_quad', 'HeavyQuadBody'),
};
export const compileActors = (models: Readonly<Record<string, string>> = sources) => {
  return Object.entries(models).map(([name, source]) => {
    const entries = [{ name, path: name + '.ashfox' }];
    const cfg = JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'motion',
      packages: [
        {
          name: 'actors',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries,
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist' },
      exports: [],
    });
    const result = compileDirectoryWorkspace(
      cfg,
      [{ path: 'assets/models/' + name + '.ashfox', source }],
      loadStdLibsCached(),
    );
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    assert.equal(result.products.length, entries.length);
    const p = result.products[0]!;
    assert.equal(p.kind, 'model');
    return p;
  });
};
