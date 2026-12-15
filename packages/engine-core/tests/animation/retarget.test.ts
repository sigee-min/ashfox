import { auditModel } from '../../src/audit/model/telemetrySum';
import { eyePalette, wideEyeStamp, eyeFace } from '../support/eyes';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
  virtualLibrarySpecifierFromPath,
  type AnimationClip,
  type BoneNode,
  type CompiledModel,
} from '../../src';
import { retargetHumanoidClip } from '../../src/animation/retarget';

const repoRoot = path.resolve(__dirname, '../../../..');

const loadStd = (dir: string, rel = '', out = new Map<string, string>()): Map<string, string> => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) loadStd(full, next, out);
    else if (entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};
const virtualLibs = loadStd(path.join(repoRoot, 'packages/library/std'));

const compileSkeletonModel = (skeletonName: string): CompiledModel => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'retarget-test',
    packages: [
      {
        name: 'kit',
        root: 'assets/module/kit',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [],
          modules: [{ subpath: './skin', path: 'skin.ashfox' }],
          dependencies: [],
        },
      },
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'hero', path: 'hero.ashfox' }],
          modules: [],
          dependencies: [{ name: 'kit' }],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: ['dist/**'],
    build: { directory: 'dist/build' },
    exports: [
      {
        name: 'hero',
        entry: { packageName: 'models', entryName: 'hero' },
        format: 'glb',
        directory: 'dist/hero',
      },
    ],
  });
  const modSrc = `ashfox 1
module kit_skin {
  export resource Skin : surface_contract { material = double; chart skull { layout = box; coverage = opaque; } chart body { layout = box; coverage = opaque; } }
}
`;
  const source = `ashfox 1
model hero {
  import "std/model/rig/biped" as biped;
  import "std/model/motion/humanoid/locomotion" as loco;
  import "kit/skin" as ks;
  surface s : ks.Skin {
    material = double;
    texture atlas {
      density = 2; atlas = (64px, 64px); background = void; background_alpha = 0;
      palette { ${eyePalette} void = #000000; skin = (#6c7682, #8c96a4, #b0bac8); }
      ${wideEyeStamp} chart skull { layout = box; fill = skin; ${eyeFace(0, 2)} } chart body { layout = box; fill = skin; roughness = 0.7; grain = none; }
      tone painterly;
    }
  }
  component Body {
    requires rig skeleton: biped.BipedRig;
    requires surface skin: ks.Skin;
    bind bone R to skeleton.root; bind bone P to skeleton.pelvis; bind bone S to skeleton.spine;
    bind bone C to skeleton.chest; bind bone N to skeleton.neck; bind bone H to skeleton.head;
    bind bone LA to skeleton.left_arm; bind bone LF to skeleton.left_forearm; bind bone LH to skeleton.left_hand;
    bind bone RA to skeleton.right_arm; bind bone RF to skeleton.right_forearm; bind bone RH to skeleton.right_hand;
    bind bone W to skeleton.weapon;
    bind bone LL to skeleton.left_leg; bind bone LS to skeleton.left_shin; bind bone LT to skeleton.left_foot;
    bind bone RL to skeleton.right_leg; bind bone RS to skeleton.right_shin; bind bone RT to skeleton.right_foot;
    geometry {
      bone R { bone P { cube torso { origin = (-2u, 10u, -2u); size = (4u, 8u, 4u); surface = skin.body; }
        bone S { bone C { bone N { bone H { cube skull { origin = (-2u,18u,-2u); size = (4u,4u,4u); surface = skin.skull; } } } bone LA { bone LF { bone LH {} } } bone RA { bone RF { bone RH { bone W {} } } } } }
        bone LL { bone LS { bone LT {} } } bone RL { bone RS { bone RT {} } }
      } }
    }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.${skeletonName};
  motions = [loco.biped_walk];
  use b : Body { skeleton = biped.BipedRig; skin = s; }
}
`;
  const res = compileDirectoryWorkspace(
    cfg,
    [
      { path: 'assets/module/kit/skin.ashfox', source: modSrc },
      { path: 'assets/models/hero.ashfox', source },
    ],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : res.diagnostics.map((d) => d.message).join('\n'));
  const prod = res.products.find((p) => p.kind === 'model');
  assert.ok(prod && prod.kind === 'model');
  return auditModel(prod);
};

const syntheticClip: AnimationClip = {
  id: 'probe' as AnimationClip['id'],
  name: 'probe',
  durationSeconds: 1,
  fps: 24,
  loop: 'once',
  triggers: {},
  cues: [],
  channels: {
    pelvis_pos: {
      id: 'pelvis_pos' as AnimationClip['channels'][string]['id'],
      targetNodeId: 'pelvis' as AnimationClip['channels'][string]['targetNodeId'],
      property: 'position',
      keys: [
        {
          id: 'k1' as AnimationClip['channels'][string]['keys'][number]['id'],
          timeSeconds: 0,
          value: [1, 10, 2],
          interpolation: 'linear',
        },
      ],
    },
    left_arm_rot: {
      id: 'left_arm_rot' as AnimationClip['channels'][string]['id'],
      targetNodeId: 'left_arm' as AnimationClip['channels'][string]['targetNodeId'],
      property: 'rotation',
      keys: [
        {
          id: 'k2' as AnimationClip['channels'][string]['keys'][number]['id'],
          timeSeconds: 0,
          value: [50, 0, 0],
          interpolation: 'linear',
        },
      ],
    },
  },
};

const bonesOf = (model: CompiledModel): readonly BoneNode[] =>
  Object.values(model.scene.nodes).filter((n): n is BoneNode => n.kind === 'bone');

const stdBones = bonesOf(compileSkeletonModel('BipedSkeleton'));
const dwarfBones = bonesOf(compileSkeletonModel('DwarfBipedSkeleton'));
const warlordBones = bonesOf(compileSkeletonModel('WarlordBipedSkeleton'));

// Compiled bones store accumulated bind origins in transform.pivot while transform.position === [0,0,0].
assert.deepEqual(stdBones.find((b) => b.name === 'pelvis')?.transform.position, [0, 0, 0]);
assert.equal(
  retargetHumanoidClip(syntheticClip, stdBones),
  syntheticClip,
  'BipedSkeleton must yield 1.0 proportion ratios and identity retargeting',
);

const dwarfRetargeted = retargetHumanoidClip(syntheticClip, dwarfBones);
assert.notEqual(dwarfRetargeted, syntheticClip);
assert.throws(
  () =>
    retargetHumanoidClip(
      syntheticClip,
      dwarfBones.filter((b) => b.role !== 'hips'),
    ),
  /hips role/,
);
const rename = (id: string) => ('opal_' + id) as BoneNode['id'];
const renamed = retargetHumanoidClip(
  {
    ...syntheticClip,
    channels: Object.fromEntries(
      Object.entries(syntheticClip.channels).map(([key, ch]) => [
        key,
        { ...ch, targetNodeId: rename(ch.targetNodeId) },
      ]),
    ),
  },
  dwarfBones.map((b) => ({
    ...b,
    id: rename(b.id),
    name: rename(b.id),
    parentId: b.parentId && rename(b.parentId),
  })),
);
for (const ch of Object.values(dwarfRetargeted.channels))
  assert.deepEqual(renamed.channels[ch.id]!.keys, ch.keys);
const dwarfPelvis = dwarfRetargeted.channels.pelvis_pos!.keys[0]!.value;
// Dwarf pelvis=7u/12u -> 0.583333; leg=(3.5+2.2)/10.5 -> 0.542857.
assert.ok(
  Math.abs((dwarfPelvis[1] as number) - (10 * 7) / 12) < 1e-4,
  `Expected ~5.8333, got ${dwarfPelvis[1]}`,
);
assert.ok(
  Math.abs((dwarfPelvis[2] as number) - (2 * 5.7) / 10.5) < 1e-4,
  `Expected ~1.0857, got ${dwarfPelvis[2]}`,
);

const dwarfArm = dwarfRetargeted.channels.left_arm_rot!.keys[0]!.value;
assert.ok(
  (dwarfArm[2] as number) > 10,
  `Expected wide dwarf shoulder adduction >10deg, got ${dwarfArm[2]}`,
);

const warlordRetargeted = retargetHumanoidClip(syntheticClip, warlordBones);
const warlordPelvis = warlordRetargeted.channels.pelvis_pos!.keys[0]!.value;
const warlordArm = warlordRetargeted.channels.left_arm_rot!.keys[0]!.value;
assert.ok(
  Math.abs((warlordPelvis[1] as number) - (10 * 18) / 12) < 1e-4,
  `Expected 15, got ${warlordPelvis[1]}`,
);
assert.ok(
  (warlordArm[2] as number) > 4,
  `Expected positive warlord shoulder adduction >4deg, got ${warlordArm[2]}`,
);

console.log('retarget proportions regression tests ok');
