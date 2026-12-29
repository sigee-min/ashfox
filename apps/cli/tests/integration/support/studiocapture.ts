import { createHash } from 'node:crypto';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { decodePngBytesRgba, waitForMeshoptEncoder } from '@ashfox/engine-core';
import type { ChromeRenderer } from '../../../src/observe/chrome';
import { renderMedia } from '../../../src/observe/operations';
import { prepare, sealObservation } from '../../../src/observe/prepare';

const stonePad = `ashfox 1
structure stone_pad {
 size = (5b, 3b, 5b);
 palette { stone = stone_bricks; }
 box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }
 box { from = (1b, 1b, 1b); to = (2b, 2b, 2b); block = stone; }
}`;

async function studioFrame(
  browser: ChromeRenderer,
  fixture: { name: string; source: string },
  view: 'sample' | 'peak',
  preset?: (typeof studioPresets)[number],
) {
  const asset = prepare(sealObservation({ ...fixture, libraries: [{ name: 'std' }] }), {
    previewViews: [view],
  });
  const controls = preset ? readRenderControls({ look: preset, quality: 'high' }) : undefined;
  const media = await renderMedia(asset, view, browser, new AbortController().signal, controls);
  const image = decodePngBytesRgba(media.bytes);
  assert.ok(image);
  const { width, height } = image;
  const pixels = Buffer.from(image.rgba);
  const darkBackground = Buffer.from([36, 39, 45, 255]);
  for (const x of [0, width - 1]) {
    for (const y of [0, height - 1]) {
      const offset = (y * width + x) * 4;
      const corner = pixels.subarray(offset, offset + 4);
      if (view === 'sample') assert.equal(corner[3], 0, fixture.name);
      else assert.deepEqual(corner, darkBackground, fixture.name);
    }
  }
  checkForeground(pixels, view === 'peak' ? darkBackground : undefined);
  return pixels;
}

function checkForeground(pixels: Buffer, background: Buffer | undefined) {
  let bright = 0,
    dark = 255,
    visible = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3]! < 128 || (background && pixels.compare(background, 0, 4, i, i + 4) === 0))
      continue;
    visible++;
    const value = pixels[i]! + pixels[i + 1]! + pixels[i + 2]!;
    bright = Math.max(bright, value / 3);
    dark = Math.min(dark, value / 3);
  }
  // A moonlit shadow can have less than ten levels of total signal.
  assert.ok(
    visible > 100 && bright - dark > Math.min(10, bright / 10),
    'visible, nonuniform foreground',
  );
}

export const inlineBoxSource = `ashfox 1
model box_demo {
  resource Rig : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton Skel : Rig { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Surf : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Surf {
    material = opaque;
    texture atlas {
      density = 2;
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#7a5230, #9a6e44, #bc8e60); }
      chart body { layout = box; fill = tone; }
    }
  }
  component Box {
    requires rig skeleton: Rig;
    requires surface skin: Surf;
    bind bone root to skeleton.root;
    geometry { bone root { cube body { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
  }
  motion idle : Rig {
    purpose = rest;
    duration = 10s; fps = 30; loop = loop; rest_relative = true;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 5s = (0deg, 180deg, 0deg) linear; key 10s = (0deg, 360deg, 0deg) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [idle = idle];
  use model : Box { skeleton = Rig; skin = coat; }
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
  preset?: (typeof studioPresets)[number],
) => {
  const block = `${preset ? `look { preset = ${preset}; }` : ''}
 preview sample { size = (192, 160); background = transparent; }`;
  return {
    name: name + '.ashfox',
    source: source.replace('{', '{' + block),
    files: {},
  };
};

function countLightingDelta(frame: Buffer, prior: Buffer) {
  let different = 0;
  for (let i = 0; i < frame.length; i += 4) {
    if (
      frame[i + 3]! > 128 &&
      prior[i + 3]! > 128 &&
      Math.max(
        Math.abs(frame[i]! - prior[i]!),
        Math.abs(frame[i + 1]! - prior[i + 1]!),
        Math.abs(frame[i + 2]! - prior[i + 2]!),
      ) > 3
    )
      different++;
  }
  return different;
}

function checkLighting(frame: Buffer, prior: Buffer, name: string, preset: string) {
  assert.ok(
    countLightingDelta(frame, prior) > 50,
    `${name} ${preset} must change foreground lighting`,
  );
}

async function checkSheetFocus(browser: ChromeRenderer, name: string, source: string) {
  const structure = name === 'stone_pad';
  const capture = async (options: string, scale = 1) => {
    const block = `preview sample {
      size = (${192 * scale}, ${160 * scale}); background = transparent;
      camera { preset = portrait_subject; focus = subject; }
      ${options}
    }`;
    const fixture = { name: name + '.ashfox', files: {}, source: source.replace('{', '{' + block) };
    const asset = prepare(sealObservation({ ...fixture, libraries: [{ name: 'std' }] }), {
      previewViews: ['sample'],
    });
    const media = await renderMedia(asset, 'sample', browser, new AbortController().signal);
    const image = decodePngBytesRgba(media.bytes);
    assert.ok(image);
    return Buffer.from(image.rgba);
  };
  const sheet = await capture('sheet = turnaround;', 2);
  const angles = [
    structure ? 'azimuth = 180; elevation = 12;' : 'camera = front;',
    `camera = perspective; azimuth = 45; elevation = ${structure ? 22 : 20};`,
  ];
  for (const [column, angle] of angles.entries()) {
    const single = await capture(angle);
    // Exclude badges and the two-pixel grid dividers.
    for (let y = 25; y < 159; y++) {
      const start = (y * 384 + column * 192 + 1) * 4;
      const reference = (y * 192 + 1) * 4;
      assert.ok(
        sheet
          .subarray(start, start + 190 * 4)
          .equals(single.subarray(reference, reference + 190 * 4)),
        `${name} tile ${column} row ${y}`,
      );
    }
  }
}

export async function testStudioLooks(root: string, browser: ChromeRenderer) {
  await waitForMeshoptEncoder();
  for (const [name, source] of studioSources) {
    await checkSheetFocus(browser, name, source);
    const fixture = studioFixture(name, source, 'sunlit_voxel');
    const lens = (fov: number, ev: number) =>
      studioFrame(
        browser,
        {
          ...fixture,
          source: fixture.source.replace(
            'preview sample {',
            `preview sample { camera { fov = ${fov}; ev_compensation = ${ev}; }`,
          ),
        },
        'sample',
      );
    const normal = await lens(30, 0);
    assert.notDeepEqual(await lens(60, 0), normal, name + ' changes projection');
    checkLighting(await lens(30, -1), normal, name, 'manual exposure');
    const frames: Buffer[] = [];
    for (const preset of studioPresets) {
      const frame = await studioFrame(browser, studioFixture(name, source, preset), 'sample');
      if (frames.length === 0) {
        const plain = studioFixture(name, source);
        const inspection = await studioFrame(browser, plain, 'sample');
        // Enclosed captures keep their HDR lighting pass even without an authored look.
        if (name === 'stone_pad') assert.equal(countLightingDelta(inspection, frame), 0);
        else checkLighting(inspection, frame, name, 'inspection');
        assert.deepEqual(await studioFrame(browser, plain, 'sample', preset), frame);
        assert.equal(
          countLightingDelta(frame, frame),
          0,
          `${name} ${preset} identical negative control`,
        );
        assert.throws(
          () => checkLighting(frame, frame, name, preset),
          /must change foreground lighting/,
        );
      }
      for (const prior of frames) checkLighting(frame, prior, name, preset);
      frames.push(frame);
    }
  }
  const name = 'spore_bloom.ashfox';
  const source = fs.readFileSync(path.join(root, 'docs/showcase/assets/vfx', name), 'utf8');
  const hashes = new Set<string>();
  for (const preset of studioPresets) {
    const frame = await studioFrame(browser, { name, source }, 'peak', preset);
    hashes.add(createHash('sha256').update(frame).digest('hex'));
  }
  assert.equal(hashes.size, studioPresets.length, 'each preset changes the VFX pixels');
}
