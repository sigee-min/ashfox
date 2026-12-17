/** A small two-tone face for rig and motion fixtures. Coordinates are atlas texels. */
export const eyePalette = 'pupil = #182230; sparkle = #eee4cb;';
export const eyeStamp = `stamp gaze {
  size = (4px, 2px);
  rect iris { at = (0px, 0px); size = (1px, 2px); mirror = x; fill = pupil; }
  dot gleam { at = (0px, 0px); mirror = x; fill = sparkle; }
}`;
export const eyeFace = (x: number, y: number) =>
  `face north { stamp gaze { at = (${x}px, ${y}px); } }`;

export const wideEyeStamp = `stamp gaze {
  size = (8px, 4px);
  rect iris { at = (0px, 0px); size = (2px, 4px); mirror = x; fill = pupil; }
  dot gleam { at = (1px, 1px); mirror = x; fill = sparkle; }
}`;

export const smallFace = `stamp pair {
  size = (4px, 2px);
  rect iris { at = (0px, 0px); size = (2px, 2px); mirror = x; fill = pupil; }
  dot shine { at = (0px, 0px); mirror = x; fill = sparkle; }
}`;
export const smallHead = `chart portrait { layout = box; fill = tone; face east { stamp pair { at = (0px, 1px); } } }`;

export const rigChart = (joint: string) =>
  `chart b_${joint} { layout = box; fill = tone; ${joint === 'head' ? 'face east { stamp pair { at = (0px,1px); } }' : ''} }`;

export const rigPortrait = (
  rig: string,
  joint = 'head',
  atlasSize?: number,
  withFaceSlot = false,
) =>
  withFaceSlot
    ? `
  resource Portrait : surface_contract { chart portrait { layout = box; coverage = opaque; } chart face_neutral { layout = flat; coverage = binary; } chart face_blink { layout = flat; coverage = binary; } material = cutout; }
  surface face_skin: Portrait {
    material = cutout;
    texture face_atlas {
      density = 2; ${atlasSize ? `atlas = (${atlasSize}px, ${atlasSize}px);` : ''} background = tone; background_alpha = 0;
      palette { tone = (#606a78, #8c98a8, #c4d0df); ${eyePalette} }
      ${smallFace}
      ${smallHead}
      chart face_neutral { layout = flat; mask { rect m { at = (0px, 0px); size = (4px, 4px); } } fill = tone; }
      chart face_blink { layout = flat; mask { rect m { at = (0px, 0px); size = (4px, 4px); } } fill = tone; }
    }
  }
  component PortraitHead {
    requires rig skeleton: ${rig};
    requires surface skin: Portrait;
    bind bone head to skeleton.${joint};
    geometry { bone head { cube skull { at = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = skin.portrait; } expression_slot face { at = (1u, 23u, -1.06u); size = (2u, 2u); u_axis = (-1u, 0, 0); v_axis = (0, 1u, 0); neutral = skin.face_neutral; blink = skin.face_blink; } } }
  }
  use portrait : PortraitHead { skeleton = ${rig}; skin = face_skin; }
`
    : `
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
    geometry { bone head { cube skull { at = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = skin.portrait; } } }
  }
  use portrait : PortraitHead { skeleton = ${rig}; skin = face_skin; }
`;
