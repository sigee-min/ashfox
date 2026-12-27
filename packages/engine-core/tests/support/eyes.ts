/** A small two-tone face for rig and motion fixtures. Coordinates are atlas texels. */
export const eyePalette = 'pupil = #182230; sparkle = #eee4cb;';
export const eyeFace = (x: number, y: number) =>
  `face north { stamp gaze { at = (${x}px, ${y}px); } }`;

export const wideEyeStamp = `stamp gaze {
  size = (8px, 4px);
  rect iris { at = (0px, 0px); size = (2px, 4px); mirror = x; fill = pupil; }
  dot gleam { at = (1px, 1px); mirror = x; fill = sparkle; }
}`;

const smallFace = `stamp pair {
  size = (4px, 2px);
  rect iris { at = (0px, 0px); size = (2px, 2px); mirror = x; fill = pupil; }
  dot shine { at = (0px, 0px); mirror = x; fill = sparkle; }
}`;
const smallHead = `chart portrait { layout = box; fill = tone; face east { stamp pair { at = (0px, 1px); } } }`;

export const rigPortrait = (rig: string, joint: string) => `
  resource Portrait : surface_contract { chart portrait { layout = box; coverage = opaque; } material = opaque; }
  surface face_skin: Portrait {
    material = opaque;
    texture face_atlas {
      density = 2; atlas = (256px, 256px); background = tone; background_alpha = 255;
      palette { k = #171a21; tone = (#606a78, #8c98a8, #c4d0df); ${eyePalette} }
      ${smallFace}
      ${smallHead}
    }
  }
  component PortraitHead {
    requires rig skeleton: ${rig};
    requires surface skin: Portrait;
    bind bone head to skeleton.${joint};
    geometry { bone head { cube skull { at = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = skin.portrait;
      patch gaze { face=west; at=(0px,1px); initial=neutral;
        ${['neutral', 'lowered', 'half', 'slit', 'shut'].map((key, i) => `variant ${key} { rows=["${i === 4 ? 'k..k' : 'kk.k'}"]; }`).join(' ')}
      }
      patch face { face=north; at=(0px,1px); initial=neutral;
        ${['neutral', 'lowered', 'half', 'slit', 'blink', 'happy', 'angry', 'hurt', 'alert'].map((key, i) => `variant ${key} { rows=["${i === 4 ? 'k..k' : 'kk.k'}"]; }`).join(' ')}
      } } } }
  }
  use portrait : PortraitHead { skeleton = ${rig}; skin = face_skin; }
`;
