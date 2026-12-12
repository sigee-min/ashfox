import assert from 'node:assert/strict';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
type Render = (
  args: string[],
  options: { input?: string },
) => Promise<{ status: number | null; stdout: Buffer; stderr: Buffer }>;

const stonePad = `ashfox 1
structure stone_pad {
 size = (5b, 3b, 5b); data_version = 3955;
 palette { stone = "minecraft:stone_bricks"; }
 box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }
 box { from = (1b, 1b, 1b); to = (2b, 2b, 2b); block = stone; }
}`;

async function studioFrame(runAsync: Render, args: string[], input?: string) {
  const result = await runAsync(['render', ...args], { input });
  assert.equal(result.status, 0, result.stderr.toString());
  const image = decodePngBytesRgba(result.stdout);
  assert.ok(image);
  const pixels = Buffer.from(image.rgba);
  let bright = 0,
    dark = 255,
    visible = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3]! < 32) continue;
    visible++;
    const value = pixels[i]! + pixels[i + 1]! + pixels[i + 2]!;
    bright = Math.max(bright, value / 3);
    dark = Math.min(dark, value / 3);
  }
  assert.ok(visible > 100 && bright - dark > 10, 'visible, nonuniform foreground');
  return pixels;
}

export const inlineBoxSource = `ashfox 1
model box_demo {
  rig contract Rig { joint root { parent = none; role = root; channels = rotation; } }
  skeleton Skel implements Rig { bind root { parent_origin = (0u, 0u, 0u); } }
  surface contract Surf { chart body box { coverage = opaque; } material = opaque; }
  surface coat: Surf {
    material = opaque;
    texture atlas {
      density = 2;
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#7a5230, #9a6e44, #bc8e60); }
      chart body box { fill = tone; }
    }
  }
  component Box {
    requires rig skeleton: Rig;
    requires surface skin: Surf;
    bind bone root to skeleton.root;
    geometry { bone root { cube body { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
  }
  motion idle for Rig {
    duration = 10s; fps = 30; loop = loop; rest_relative = true;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 5s = (0deg, 180deg, 0deg) linear; key 10s = (0deg, 360deg, 0deg) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [idle];
  use Box as model { skeleton = Rig; skin = coat; }
}
`;

export const studioSources = [
  ['box_demo', inlineBoxSource],
  ['stone_pad', stonePad],
] as const;
export const studioPresets = ['sunlit_voxel', 'golden_hour', 'moonlit_lantern'] as const;

export const studioFixture = (
  name: string,
  source: string,
  preset: (typeof studioPresets)[number],
) => {
  const block = `look { preset = ${preset}; }
 preview sample { width = 192; height = 160; background = transparent; }`;
  return { name: name + '.ashfox', source: source.replace('{', '{' + block), files: {} };
};

export async function testStudioLooks(root: string, runAsync: Render) {
  for (const [name, source] of studioSources) {
    const frames: Buffer[] = [];
    for (const preset of studioPresets) {
      const input = JSON.stringify(studioFixture(name, source, preset));
      const frame = await studioFrame(runAsync, ['--input-json', '--view', 'sample'], input);
      for (const prior of frames) {
        let different = 0;
        for (let i = 0; i < frame.length; i += 4) {
          if (frame[i + 3]! > 128 && Math.abs(frame[i]! - prior[i]!) > 3) different++;
        }
        assert.ok(different > 50, `${name} ${preset} must change foreground lighting`);
      }
      frames.push(frame);
    }
  }
  await studioFrame(runAsync, [
    path.join(root, 'showcase/assets/vfx/gold_burst.ashfox'),
    '--view',
    'peak',
  ]);
}
