import { eyePalette, eyeStamp, eyeFace } from '../support/eyes';
import { openAssetProject } from '../../src';
import type { AnimationClip, ProjectDocument } from '../../src/model';
import { workspaceFixture } from '../project/workspace/fixtures';

/** A biped rig with two-bone leg IK limbs, foot anchors, and a `legs` chain-free spine. */
const RIG = `
  resource Rig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint pelvis { parent = root; role=hips;side=none; channels = (position, rotation, scale); }
    joint torso { parent = pelvis; role=chest; channels = (rotation, scale); }
    joint head { parent = torso; role = head; channels = rotation; }
    joint arm_l { parent = torso; role=upper_limb;limb=arm;side=left; channels = rotation; }
    joint arm_r { parent = torso; role=upper_limb;limb=arm;side=right; channels = rotation; }
    joint left_thigh { parent = pelvis; role=upper_limb;limb=leg;side=left; channels = rotation; }
    joint left_shin { parent = left_thigh; role=lower_limb;limb=leg;side=left; channels = rotation; }
    joint left_foot { parent = left_shin; role=end_limb;limb=leg;side=left; channels = rotation; }
    joint right_thigh { parent = pelvis; role=upper_limb;limb=leg;side=right; channels = rotation; }
    joint right_shin { parent = right_thigh; role=lower_limb;limb=leg;side=right; channels = rotation; }
    joint right_foot { parent = right_shin; role=end_limb;limb=leg;side=right; channels = rotation; }
    ik_limb leg_l { chain = [left_thigh, left_shin]; pole = (0, 0, -1); ground = 0u; }
    ik_limb leg_r { chain = [right_thigh, right_shin]; pole = (0, 0, -1); ground = 0u; }
    anchor foot_l { joint = left_foot; offset = (0u, -1u, 0u); }
    anchor foot_r { joint = right_foot; offset = (0u, -1u, 0u); }
  }
  skeleton Skel : Rig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind pelvis { parent_origin = (0u, 8u, 0u); }
    bind torso { parent_origin = (0u, 2u, 0u); }
    bind head { parent_origin = (0u, 4u, 0u); }
    bind arm_l { parent_origin = (-3u, 3u, 0u); }
    bind arm_r { parent_origin = (3u, 3u, 0u); }
    bind left_thigh { parent_origin = (-2u, 0u, 0u); }
    bind left_shin { parent_origin = (0u, -4u, 0u); }
    bind left_foot { parent_origin = (0u, -4u, 0u); }
    bind right_thigh { parent_origin = (2u, 0u, 0u); }
    bind right_shin { parent_origin = (0u, -4u, 0u); }
    bind right_foot { parent_origin = (0u, -4u, 0u); }
  }
  resource Skin : surface_contract { chart skull { layout = box; coverage = opaque; } chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px); density = 1; background = fur; background_alpha = 255;
      palette { ${eyePalette} fur = (#6e4219, #8b5a2b, #ab7644); }
      ${eyeStamp} chart skull { layout = box; fill = fur; ${eyeFace(0, 1)} } chart body { layout = box; fill = fur; grain = none; }
    }
  }
  component Body {
    requires rig r : Rig;
    requires surface s : Skin;
    bind bone root to r.root; bind bone pelvis to r.pelvis; bind bone torso to r.torso;
    bind bone head to r.head; bind bone arm_l to r.arm_l; bind bone arm_r to r.arm_r;
    bind bone left_thigh to r.left_thigh; bind bone left_shin to r.left_shin;
    bind bone left_foot to r.left_foot; bind bone right_thigh to r.right_thigh;
    bind bone right_shin to r.right_shin; bind bone right_foot to r.right_foot;
    geometry {
      bone root {
        cube hub { at = (-1u, 7u, -1u); size = (2u, 2u, 2u); surface = s.body; }
        bone pelvis {
          bone torso { bone head { cube skull { at = (-2u,14u,-2u); size = (4u,4u,4u); surface = s.skull; } } bone arm_l {} bone arm_r {} }
          bone left_thigh { bone left_shin { bone left_foot {} } }
          bone right_thigh { bone right_shin { bone right_foot {} } }
        }
      }
    }
  }
`;

export const creatureSource = (motions: string, names: readonly string[]): string => `ashfox 1
model creature {${RIG}
${motions}
  settings { density = 16; forward = north; profile = creature; }
  skeleton = Skel;
  motions = [${names.join(', ')}];
  use Body { r = Rig; s = skin; }
}
`;

type OpenedProject = Extract<ReturnType<typeof openAssetProject>, { ok: true }>['project'];

export type CompiledCreature =
  | {
      readonly ok: true;
      readonly document: ProjectDocument;
      readonly project: OpenedProject;
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly {
        readonly code: string;
        readonly message: string;
      }[];
    };

export const compileCreature = (motions: string, names: readonly string[]): CompiledCreature => {
  return compileCreatureSource(creatureSource(motions, names));
};
export const compileCreatureSource = (source: string): CompiledCreature => {
  const result = openAssetProject({
    workspace: workspaceFixture([{ path: 'creature/main.ashfox', source }], {
      root: 'creature',
      packageName: 'creature',
      entries: [{ name: 'creature', path: 'main.ashfox' }],
    }),
    entry: { packageName: 'creature', entryName: 'creature' },
    identity: { id: 'project:authoring', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  return result.ok
    ? { ok: true, document: result.project.document, project: result.project }
    : { ok: false, diagnostics: result.diagnostics };
};

export const diagnosticCodes = (compiled: CompiledCreature): readonly string[] =>
  compiled.ok ? [] : compiled.diagnostics.map((d) => d.code);

export const onlyClip = (document: ProjectDocument): AnimationClip =>
  Object.values(document.animations)[0]!;

/** Rotation keys (bone-space quaternions) of one joint channel in a compiled clip. */
export const channelOf = (
  clip: AnimationClip,
  node: string,
  property: 'position' | 'rotation' | 'scale',
) => Object.values(clip.channels).find((c) => c.targetNodeId === node && c.property === property);
