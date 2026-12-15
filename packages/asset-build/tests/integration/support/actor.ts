import {
  wideEyeStamp,
  eyeFace,
  eyePalette,
} from '../../../../../packages/engine-core/tests/support/eyes';
const skinContract = `resource ActorSkin : surface_contract {
    chart base { layout = box; coverage = opaque; }
    chart torso { layout = box; coverage = opaque; }
    chart head { layout = box; coverage = opaque; }
    chart arm { layout = box; coverage = opaque; }
    material = opaque;
  }`;
const skinSurface = `surface skin: ActorSkin {
    material = opaque;
    texture atlas {
      density = 2; roughness = 0.72;
      background = bg; background_alpha = 255;
      palette { ${eyePalette}
        bg = #141820;
        stone = (#48515e, #667282, #8996a8);
        body = (#3d526b, #5a7799, #7ea1c9);
        gold = (#8c621c, #c9922c, #f0c254);
      }
      chart base { layout = box; fill = stone; roughness = 0.80; grain = soft; pattern border { paint = gold; width = 1px; edges = all; } pattern ao { strength = 0.35; radius = 0.6u; } }
      chart torso { layout = box; fill = body; grain = soft; pattern gradient { to = stone; axis = y; space = local; soft = 0.25; } pattern ao { strength = 0.35; radius = 0.6u; } }
      ${wideEyeStamp}
      chart head { layout = box; fill = gold; roughness = 0.32; metallic = 0.85; grain = none; ${eyeFace(2, 4)} }
      chart arm { layout = box; fill = body; grain = soft; pattern gradient { to = gold; axis = y; space = local; soft = 0.25; } }
      grain soft { seed = 91; }
      tone painterly;
    }
  }`;

const actorSource = (surface: string, prefix: string) => `ashfox 1
model bedrock_actor {
  ${surface}
  resource ActorRig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint body { parent = root; role = chest; channels = rotation; }
    joint head { parent = body; role = head; channels = rotation; }
    joint arm_l { parent = body; role=upper_limb;limb=arm;side=left; channels = rotation; }
    joint arm_r { parent = body; role=upper_limb;limb=arm;side=right; channels = rotation; }
  }
  skeleton ActorSkel : ActorRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind body { parent_origin = (0u, 8u, 0u); }
    bind head { parent_origin = (0u, 18u, 0u); }
    bind arm_l { parent_origin = (-5u, 16u, 0u); }
    bind arm_r { parent_origin = (5u, 16u, 0u); }
  }
  component Actor {
    requires rig skeleton: ActorRig;
    requires surface coat: ${prefix}ActorSkin;
    bind bone root to skeleton.root;
    bind bone body to skeleton.body;
    bind bone head to skeleton.head;
    bind bone arm_l to skeleton.arm_l;
    bind bone arm_r to skeleton.arm_r;
    geometry {
      bone root {
        cube plinth { origin = (-5u, 0u, -5u); size = (10u, 8u, 10u); surface = coat.base; }
        bone body {
          cube chest { origin = (-4u, 8u, -3u); size = (8u, 10u, 6u); surface = coat.torso; }
          bone head { cube skull { origin = (-3u, 18u, -3u); size = (6u, 6u, 6u); surface = coat.head; } }
          bone arm_l { cube limb_l { origin = (-7u, 10u, -1.5u); size = (3u, 8u, 3u); surface = coat.arm; } }
          bone arm_r { cube limb_r { origin = (4u, 10u, -1.5u); size = (3u, 8u, 3u); surface = coat.arm; } }
        }
      }
    }
  }
  motion idle : ActorRig {
    duration = 2s; fps = 24; loop = loop; rest_relative = true;
    track head.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 1s = (0deg, 8deg, 0deg) linear; key 2s = (0deg, 0deg, 0deg) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = ActorSkel;
  motions = [idle];
  use actor : Actor { skeleton = ActorRig; coat = ${prefix}skin; }
}
`;

export const BEDROCK_ACTOR_SOURCE = actorSource(
  `${skinContract}
  ${skinSurface}`,
  '',
);

export const ACTOR_SKIN_MODULE = {
  path: 'assets/models/actor_skin.ashfox',
  source: `ashfox 1
module actor_skin {
  export ${skinContract}
  export ${skinSurface}
}`,
};

export const MODULAR_ACTOR_SOURCE = actorSource('import "./actor_skin.ashfox" as paint;', 'paint.');
