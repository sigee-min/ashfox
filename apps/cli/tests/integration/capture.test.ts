'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { decodePngBytesRgba } from '@ashfox/engine-core';

const root = path.resolve(__dirname, '../../../..'),
  cli = path.join(__dirname, '../../dist/ashfox.cjs');
const fox = path.join(root, 'showcase/assets/models/red_fox.ashfox'),
  berryThicket = path.join(root, 'showcase/assets/models/berry_thicket.ashfox'),
  sword = path.join(root, 'showcase/assets/sprites/iron_sword.ashfox'),
  cottage = path.join(root, 'showcase/assets/structures/tavern.ashfox');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-capture-test-'));

interface RunResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

const runAsync = (
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: temp,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
    child.stdin.end(options.input);
  });

const png = (bytes: Buffer, width: number, height: number) => {
  assert.ok(bytes.length > 24, 'PNG output must be non-empty');
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(bytes.readUInt32BE(16), width);
  assert.equal(bytes.readUInt32BE(20), height);
};

const countChromaticPixels = (bytes: Buffer, minChroma = 40): number => {
  const decoded = decodePngBytesRgba(bytes);
  assert.ok(decoded, 'rendered PNG must decode to RGBA');
  const { rgba } = decoded;
  let chromatic = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3]! < 16) continue;
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) >= minChroma) chromatic += 1;
  }
  return chromatic;
};

const inlineBoxSource = `ashfox 1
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

const boxInputJson = (body: string) =>
  JSON.stringify({
    source: inlineBoxSource.replace(/(\}\s*)$/, `  preview v {\n${body}\n  }\n$1`),
    name: 'box_demo.ashfox',
    files: {},
  });

async function main() {
  // Single minimal CDP pipe smoke + pure-Node CLI validation checks in parallel.
  const retiredCases = [
    ['render', fox, '--camera', 'left'],
    ['render', fox, '--gif'],
    ['render', sword, '--scale', '12'],
    ['render', cottage, '--cutaway', '4'],
    ['render', '--stdin', '--input-format', 'png'],
    ['render', 'fake.png'],
    ['render', sword, '--view', 'nonexistent'],
  ];

  const [smokeResult, berryResult, tavernResult, retiredResults, badClip, noBrowser] =
    await Promise.all([
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('camera = left; width = 160; height = 128;'),
      }),
      runAsync(['render', berryThicket]),
      runAsync(['render', cottage]),
      Promise.all(retiredCases.map((args) => runAsync(args))),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('clip = "nonexistent";'),
      }),
      runAsync(['render', fox], {
        env: { ...process.env, ASHFOX_CHROME_PATH: '/not/a/browser' },
      }),
    ]);

  assert.equal(smokeResult.status, 0, smokeResult.stderr.toString());
  assert.equal(smokeResult.stderr.length, 0);
  png(smokeResult.stdout, 160, 128);
  assert.ok(
    countChromaticPixels(smokeResult.stdout, 35) > 200,
    'inline model render must display embedded GLB albedo textures, not monochrome clay',
  );

  assert.equal(berryResult.status, 0, berryResult.stderr.toString());
  assert.ok(
    countChromaticPixels(berryResult.stdout, 40) > 1000,
    'berry_thicket render must display richly colored GLB textures, not white clay',
  );

  assert.equal(tavernResult.status, 0, tavernResult.stderr.toString());
  assert.ok(
    countChromaticPixels(tavernResult.stdout, 40) > 2000,
    'tavern render must display richly colored LOD0 textures without untextured LOD2 shell ghosting',
  );

  retiredResults.forEach((result, idx) => {
    assert.equal(result.status, 2, `${retiredCases[idx].join(' ')} must exit 2`);
  });

  assert.notEqual(badClip.status, 0);
  assert.equal(badClip.stdout.length, 0);

  assert.notEqual(noBrowser.status, 0);
  assert.equal(noBrowser.stdout.length, 0);

  // SIGINT abort cleanup check.
  const longRender = spawn(process.execPath, [cli, 'render', '--input-json', '--view', 'v'], {
    cwd: temp,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  longRender.stdin.end(boxInputJson('kind = gif; clip = "idle"; duration = 10; fps = 30;'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  longRender.kill('SIGINT');
  const cancelCode = await new Promise<number | null>((resolve) =>
    longRender.once('exit', (code) => resolve(code)),
  );
  assert.notEqual(cancelCode, 0);

  assert.deepEqual(fs.readdirSync(temp), [], 'No implicit asset files or workspace');
  console.log('Minimal CDP smoke, CLI validation flags, and cancellation passed');
}

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
