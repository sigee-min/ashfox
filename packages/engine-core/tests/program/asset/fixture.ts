import type { AuthoredAssetWorkspace } from '../../../src/project/workspace';
import { workspaceFixture } from '../../project/workspace/fixtures';

const IDENTITY_FRAME = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';

export const VALID_ASSET_SOURCE = `ashfox 1
model wolf {
  export resource CreatureRig : rig_contract {
    handedness = right;
    ${IDENTITY_FRAME}
    joint root {
      parent = none;
      role = root;
      ${IDENTITY_FRAME}
      channels = (rotation, scale);
      mirror = none;
    }
  }
  export skeleton Wolf : CreatureRig {
    bind root { parent_origin = (0u, 0u, 0u); ${IDENTITY_FRAME} }
  }
  export resource speckle : grain {
    tone cluster { cell = (2, 2, 2); mid_cell = (3, 3, 3); }
  }
  export resource Fur : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface red_fur: Fur {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px);
      background = shadow;
      background_alpha = 255;
      palette { shadow = #4a170f; body = (#4a170f, #a83a1f, #e06b32); }
      chart body { layout = box; at = (0px, 0px); fill = body; }
      grain speckle { seed = 23; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: CreatureRig;
    requires surface skin: Fur;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso {
          at = (-2u, 0u, -2u);
          size = (4u, 4u, 4u);
          surface = skin.body;
        }
      }
    }
  }
  settings { density = 16; forward = north; }
    skeleton = Wolf;
    use body : Body { skeleton = CreatureRig; skin = red_fur; }
}`;

export const validAssetWorkspace = (source = VALID_ASSET_SOURCE): AuthoredAssetWorkspace =>
  workspaceFixture([{ path: 'wolf/main.ashfox', source }], {
    root: 'wolf',
    packageName: 'wolf',
    entries: [{ name: 'wolf', path: 'main.ashfox' }],
  });
