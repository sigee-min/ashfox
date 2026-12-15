/** A small two-tone face for rig and motion fixtures. Coordinates are atlas texels. */
export const eyePalette = 'pupil = #182230; sparkle = #eee4cb;';
export const eyeStamp = `stamp gaze {
  size = (4px, 2px);
  rect iris { x = 0px; y = 0px; width = 1px; height = 2px; mirror = x; fill = pupil; }
  dot gleam { at = (0px, 0px); mirror = x; fill = sparkle; }
}`;
export const eyeFace = (x: number, y: number) =>
  `face north { stamp gaze { face_role = eye; at = (${x}px, ${y}px); } }`;

export const wideEyeStamp = `stamp gaze {
  size = (8px, 4px);
  rect iris { x = 0px; y = 0px; width = 2px; height = 4px; mirror = x; fill = pupil; }
  dot gleam { at = (1px, 1px); mirror = x; fill = sparkle; }
}`;

export const smallFace = `stamp pair {
  size = (4px, 2px);
  rect iris { x = 0px; y = 0px; width = 2px; height = 2px; mirror = x; fill = pupil; }
  dot shine { at = (0px, 0px); mirror = x; fill = sparkle; }
}`;
export const smallHead = `chart portrait { layout = box; fill = tone; face east { stamp pair { face_role = eye; at = (0px, 1px); } } }`;

export const rigChart = (joint: string) =>
  `chart b_${joint} { layout = box; fill = tone; ${joint === 'head' ? 'face east { stamp pair { face_role = eye; at = (0px,1px); } }' : ''} }`;

export const rigPortrait = (rig: string, joint = 'head', atlasSize?: number) => `
  resource Portrait : surface_contract { chart portrait { layout = box; coverage = opaque; } material = opaque; }
  surface face_skin: Portrait {
    material = opaque;
    texture face_atlas {
      density = 2; ${atlasSize ? `atlas = (${atlasSize}px, ${atlasSize}px);` : ''} background = tone; background_alpha = 255;
      palette { tone = (#606a78, #8c98a8, #c4d0df); ${eyePalette} }
      ${smallFace}
      ${smallHead}
    }
  }
  component PortraitHead {
    requires rig skeleton: ${rig};
    requires surface skin: Portrait;
    bind bone head to skeleton.${joint};
    geometry { bone head { cube skull { origin = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = skin.portrait; } } }
  }
  use portrait : PortraitHead { skeleton = ${rig}; skin = face_skin; }
`;
