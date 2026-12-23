const clip = (name: string, joint: string, swing: number): string => `
  export motion ${name} : R {
    duration = 0.4s; fps = 15; loop = loop; rest_relative = true;
    track ${joint}.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.2s = (${swing}deg, 0deg, 0deg) linear;
      key 0.4s = (0deg, 0deg, 0deg) linear;
    }
  }`;

export const KIT = `ashfox 1
module motion {
  export resource R : rig_contract {
    joint root { parent = none; role = root; channels = (rotation, position); }
    joint head { parent = root; role = head; channels = rotation; }
    joint leg { parent = root; role=upper_limb;limb=leg;side=none; channels = rotation; }
  }
${clip('idle', 'head', 6)}
${clip('walk', 'leg', 35)}
${clip('sit', 'leg', 80)}
${clip('work', 'root', 20)}
}
`;

/** One chart per part: a chart may only map cubes of one size. */
const PARTS = ['torso', 'belt', 'arm', 'head', 'hat', 'limb', 'foot'] as const;

const chart = (name: string): string =>
  `chart ${name} { layout = box; fill = tone; roughness = 0.88; grain = grains.soft; pattern gradient { to = deep; axis = y; space = local; soft = 0.6; } pattern ao { strength = 0.3; radius = 0.6u; } }`;

export const actorSkeleton = `  skeleton S : kit.R {
    bind root { parent_origin = (0u, 8u, 0u); }
    bind head { parent_origin = (0u, 6u, 0u); }
    bind leg { parent_origin = (0u, 0u, 0u); }
  }
`;
export const actorParts = (tone: string) => `  import "std/model/grain" as grains;
  resource C : surface_contract {
${PARTS.map((part) => `    chart ${part}_map { layout = box; coverage = opaque; }`).join('\n')}
    material = opaque;
  }
  surface skin: C {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #282c34; tone = (${tone}); deep = (#353c4a, #3b4252, #414a5a); }
${PARTS.map((part) => `      ${chart(`${part}_map`)}`).join('\n')}
    }
  }
  resource Visor : surface_contract {
    chart visor { layout = flat; coverage = binary; }
    material = cutout;
  }
  surface glass: Visor {
    material = cutout;
    texture lens {
      render_mode = emissive;
      density = 2; background = bg; background_alpha = 0;
      palette { bg = #282c34; tone = (${tone}); deep = (#353c4a, #3b4252, #414a5a); }
      chart visor { layout = flat; mask { rect strip { at = (0px, 0px); size = (6px, 2px); } } fill = tone; pattern border { paint = deep; width = 1px; edges = top; } }
    }
  }
  component Body {
    requires rig r: kit.R;
    requires surface u: C; requires surface v: Visor;
    bind bone b_root to r.root;
    bind bone b_head to r.head;
    bind bone b_leg to r.leg;
    geometry {
      bone b_root {
        cube torso { at = (-2u, 9u, -2u); size = (4u, 5u, 4u); surface = u.torso_map; }
        cube belt { at = (-2.5u, 8u, -2.5u); size = (5u, 1u, 5u); surface = u.belt_map; }
        cube arm_l { at = (2u, 9u, -1u); size = (2u, 5u, 2u); pivot = (2u, 14u, 0u); rotate = (0deg, 0deg, 22.5deg); mirror_x = arm_r; surface = u.arm_map; }
        bone b_head {
          cube head { at = (-1.5u, 14u, -1.5u); size = (3u, 3u, 3u); surface = u.head_map; }
          expression_slot visor { at = (1.5u, 15u, -1.5u); size = (3u, 1u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = v.visor; }
          cube hat { at = (-2u, 17u, -2u); size = (4u, 1u, 4u); surface = u.hat_map; }
        }
        bone b_leg {
          cube limb { at = (0.25u, 2u, -1u); size = (2u, 6u, 2u); mirror_x = limb_r; surface = u.limb_map; }
          cube foot { at = (0.25u, 0u, -2u); size = (2u, 2u, 3u); mirror_x = foot_r; surface = u.foot_map; }
        }
      }
    }
  }
`;

export const pkg = (
  name: string,
  root: string,
  entries: readonly { readonly name: string; readonly path: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[] = [],
  dependencies: readonly string[] = [],
) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package',
    version: 1,
    entries,
    modules,
    dependencies: dependencies.map((d) => ({ name: d })),
  },
});
