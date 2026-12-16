'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandOutput } from './support/observecheck';

const root = path.resolve(__dirname, '../../../..');
const stageTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-audit-')));
const heronEntry = path.join(stageTmp, 'tideline_heron.ashfox');
fs.copyFileSync(path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'), heronEntry);
const tramEntry = path.join(stageTmp, 'clockwork_tram.ashfox');
fs.copyFileSync(path.join(root, 'docs/showcase/assets/models/clockwork_tram.ashfox'), tramEntry);
fs.cpSync(
  path.join(root, 'docs/showcase/assets/models/finishes'),
  path.join(stageTmp, 'finishes'),
  {
    recursive: true,
  },
);
const spriteEntry = path.join(stageTmp, 'seed_pouch.ashfox');
fs.copyFileSync(path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'), spriteEntry);
const soundEntry = path.join(stageTmp, 'leaf_steps.ashfox');
fs.copyFileSync(path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'), soundEntry);

async function main() {
  const doctor = await commandOutput(['doctor', '--json'], { cwd: root });
  assert.equal(doctor.status, 0, doctor.stderr);
  const doctorJson = JSON.parse(doctor.stdout).result;
  assert.deepEqual(doctorJson.commands, [
    'init',
    'doctor',
    'check',
    'render',
    'build',
    'dev',
    'library',
    'docs',
  ]);
  assert.ok(doctorJson.outputs.includes('glb'));

  const checked = await commandOutput(['check', heronEntry], { cwd: root });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const checkEnvelope = JSON.parse(checked.stdout);
  assert.equal(checkEnvelope.format, 'ashfox-cli-result');
  assert.equal(checkEnvelope.command, 'check');
  const report = checkEnvelope.result.audit;
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.profile, 'creature');
  assert.equal(report.profileSource, 'authored');
  assert.equal(typeof report.score, 'number');
  assert.equal(report.telemetryAvailable, true);
  assert.equal(report.pillars.length, 3);
  assert.equal(report.hardGates.length, 14);
  for (const id of [
    'no_coplanar_overlap',
    'no_overhanging_expression_slots',
    'no_occluded_expression_slots',
  ]) {
    assert.ok(
      report.hardGates.some(
        (gate: { id: string; passed: boolean }) => gate.id === id && gate.passed,
      ),
    );
  }

  const retiredCheckProfile = await commandOutput(['check', heronEntry, '--profile', 'prop'], {
    cwd: root,
  });
  assert.equal(retiredCheckProfile.status, 2);
  const retiredCheckThreshold = await commandOutput(['check', heronEntry, '--threshold', '10'], {
    cwd: root,
  });
  assert.equal(retiredCheckThreshold.status, 2);
  const retiredSpriteNode = await commandOutput(['check', spriteEntry, '--node', 'body'], {
    cwd: root,
  });
  assert.equal(retiredSpriteNode.status, 2);

  const spriteInputJson = JSON.stringify({
    name: 'sprites/apple.ashfox',
    source: `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  preview inspect { sheet = inspect; }
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    at = (64px, 72px); rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { at = (48px, 54px); outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
    files: {
      'module/shared.ashfox': `ashfox 1
module shared {
  export resource red_skin : material { ramp { mode = auto; base = #c94040; preset = organic; } }
  export resource bark_wood : material { ramp { mode = auto; base = #734b34; preset = wood; } }
  export resource glint_gold : material { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export resource stem : mask {
    size = (16px, 20px);
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`,
    },
  });
  const spritePass = await commandOutput(['check', '--input-json'], {
    cwd: root,
    stdin: spriteInputJson,
  });
  assert.equal(spritePass.status, 0, spritePass.stdout + spritePass.stderr);
  assert.equal(JSON.parse(spritePass.stdout).result.audit.passed, true);

  const soundWithPreview = fs.readFileSync(
    path.join(root, 'docs/showcase/assets/sounds/glass_chime.ashfox'),
    'utf8',
  );
  const soundPass = await commandOutput(['check', '--stdin', '--name', 'glass_chime.ashfox'], {
    cwd: root,
    stdin: soundWithPreview,
  });
  assert.equal(soundPass.status, 0, soundPass.stdout + soundPass.stderr);
  assert.equal(JSON.parse(soundPass.stdout).result.audit.passed, true);

  const dirTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sheet-')));
  try {
    const spriteSheet = path.join(dirTmp, 'sprite.png');
    const soundSheet = path.join(dirTmp, 'sound.png');
    assert.equal(
      (
        await commandOutput(
          ['render', '--input-json', '--view', 'inspect', '--output', spriteSheet],
          {
            cwd: root,
            stdin: spriteInputJson,
          },
        )
      ).status,
      0,
    );
    assert.equal(
      (
        await commandOutput(
          [
            'render',
            '--stdin',
            '--name',
            'glass_chime.ashfox',
            '--view',
            'inspect',
            '--output',
            soundSheet,
          ],
          { cwd: root, stdin: soundWithPreview },
        )
      ).status,
      0,
    );
    assert.equal(fs.readFileSync(spriteSheet).readUInt32BE(16), 512);
    assert.equal(fs.readFileSync(soundSheet).readUInt32BE(16), 800);
  } finally {
    fs.rmSync(dirTmp, { recursive: true, force: true });
  }

  const tramCheck = await commandOutput(['check', tramEntry], { cwd: root });
  assert.equal(tramCheck.status, 0, tramCheck.stdout + tramCheck.stderr);
  const tramReport = JSON.parse(tramCheck.stdout).result.audit;
  assert.equal(tramReport.profile, 'prop');
  assert.equal(tramReport.passed, true);

  const retiredRenderSheet = await commandOutput(['render', heronEntry, '--sheet', 'bogus'], {
    cwd: root,
  });
  assert.equal(retiredRenderSheet.status, 2);

  for (const retired of [
    'export',
    'capabilities',
    'verify',
    'audit',
    'inspect',
    'capture',
    'replay',
    'stdio',
  ]) {
    const res = await commandOutput([retired], { cwd: root });
    assert.equal(res.status, 2, `${retired} must fail as removed command`);
  }

  await verifyDeliveryGates();
  console.log('CLI audit, delivery gate, check unification and retired-command cut passed');
}

function bareBoxSource(profileLine: string): string {
  return `ashfox 1
model box_demo {
  resource Rig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
  }
  skeleton Skel : Rig {
    bind root { parent_origin = (0u, 0u, 0u); }
  }
  resource Surf : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Surf {
    material = opaque;
    texture atlas {
      background = bg;
      background_alpha = 255;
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
  settings { density = 16; forward = north; ${profileLine} }
  skeleton = Skel;
  use model : Box { skeleton = Rig; skin = coat; }
}`;
}

async function verifyDeliveryGates() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-delivery-gate-')));
  try {
    const unprofiled = path.join(dir, 'unprofiled.ashfox');
    fs.writeFileSync(unprofiled, bareBoxSource(''));
    const expUnprofiled = await commandOutput(['build', unprofiled, '--json'], { cwd: root });
    assert.notEqual(expUnprofiled.status, 0);
    assert.match(expUnprofiled.stdout + expUnprofiled.stderr, /quality\.profile-required/);

    const lowCraftDir = path.join(dir, 'lowcraft');
    fs.mkdirSync(lowCraftDir, { recursive: true });
    const lowCraft = path.join(lowCraftDir, 'lowcraft.ashfox');
    fs.writeFileSync(lowCraft, bareBoxSource('profile = prop;'));
    const expLowCraft = await commandOutput(['build', lowCraft, '--json'], { cwd: root });
    assert.notEqual(expLowCraft.status, 0);
    assert.match(expLowCraft.stdout + expLowCraft.stderr, /quality\.gate/);

    const pkgDir = path.join(dir, 'ws');
    const wsFile = path.join(pkgDir, '.ashfoxworkspace');
    fs.mkdirSync(path.join(pkgDir, 'assets/models'), { recursive: true });
    fs.writeFileSync(
      wsFile,
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'gate-test',
        packages: [
          {
            name: 'src',
            root: 'assets/models',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              dependencies: [],
              entries: [{ name: 'box_demo', path: 'main.ashfox' }],
              modules: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'dist/build' },
        exports: [
          {
            name: 'box_demo',
            entry: { packageName: 'src', entryName: 'box_demo' },
            format: 'glb',
            directory: 'dist/models',
          },
        ],
      }),
    );
    fs.writeFileSync(path.join(pkgDir, 'assets/models/main.ashfox'), bareBoxSource(''));
    const checkOk = await commandOutput(['check', wsFile, '--json'], { cwd: pkgDir });
    assert.equal(checkOk.status, 0, checkOk.stdout + checkOk.stderr);
    const buildBlocked = await commandOutput(['build', wsFile, '--json'], { cwd: pkgDir });
    assert.notEqual(buildBlocked.status, 0);
    assert.match(buildBlocked.stdout + buildBlocked.stderr, /quality\.profile-required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main()
  .finally(() => fs.rmSync(stageTmp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
