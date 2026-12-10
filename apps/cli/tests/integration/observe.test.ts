'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-observe-test-'));
const source = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { cx = 48px; cy = 54px; outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; light = top_left; contrast = 1; specular = 2; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`;
const shared = `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material bark_wood { ramp { mode = auto; base = #734b34; preset = wood; } }
  export material glint_gold { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export mask stem {
    width = 16px; height = 20px;
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`;
const input = {
  source,
  name: 'sprites/apple.ashfox',
  files: { 'module/shared.ashfox': shared },
};
const run = (args: string[], stdin?: string | Buffer | undefined) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: temp,
    input: stdin,
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
const success = (reply: ReturnType<typeof run>) => {
  assert.equal(reply.status, 0, String(reply.stderr) + String(reply.stdout));
  return reply.stdout;
};

const assertCheckError = (args: string[], code: string, message: string): void => {
  const reply = run(['check', ...args], '{invalid source}');
  const command = args.join(' ');
  assert.equal(reply.status, 2, command);
  assert.deepEqual(
    JSON.parse(String(reply.stdout)),
    {
      format: 'ashfox-cli-result',
      version: 1,
      command: 'check',
      ok: false,
      result: null,
      diagnostics: [{ severity: 'error', code, message }],
    },
    command,
  );
};

const checkFlagDiagnostics = (workspace: string, directory: string, file: string): void => {
  for (const inputArgs of [[workspace], [directory], [file], ['--stdin'], ['--input-json']]) {
    assertCheckError([...inputArgs, '--json', '--json'], 'observe.arguments', 'Duplicate --json');
    assertCheckError(
      ['--no-cache', ...inputArgs, '--no-cache', '--json'],
      'observe.arguments',
      'Duplicate --no-cache',
    );
    assertCheckError(
      ['--json', ...inputArgs, '--unknown'],
      'observe.arguments',
      'Unknown option: --unknown',
    );
  }
  assertCheckError([file, '--stdin', '--json'], 'observe.arguments', 'Choose file or stdin');
  assertCheckError(['--stdin', '--name'], 'observe.arguments', 'Missing or unknown option: --name');
  assertCheckError(
    ['--stdin', '--name', '--json'],
    'observe.arguments',
    'Missing or unknown option: --name',
  );
  for (const flagArgs of [['--stdin'], ['--input-json'], ['--name', 'test.ashfox']]) {
    assertCheckError([...flagArgs, ...flagArgs], 'observe.arguments', `Duplicate ${flagArgs[0]}`);
  }
  for (const inputArgs of [[workspace], [directory], [file], ['--input-json']]) {
    assertCheckError([...inputArgs, '--name', ''], 'observe.arguments', '--name requires --stdin');
  }
  assertCheckError(
    [directory, '--no-cache'],
    'cli.arguments',
    'Directory verification accepts only --json',
  );
};

async function main() {
  const checkedSprite = JSON.parse(
    String(success(run(['check', '--input-json'], JSON.stringify(input)))),
  ).result;
  assert.equal(checkedSprite.kind, 'sprite');
  assert.equal(checkedSprite.receipt.width, 128);
  assert.equal(checkedSprite.evidence.length, 16384);
  assert.equal(checkedSprite.audit.passed, true);
  assert.deepEqual(checkedSprite.declarations.outputs, [{ format: 'png' }]);

  const retiredExport = run(['export', '--input-json'], JSON.stringify(input));
  assert.equal(retiredExport.status, 2);
  const retiredPngInput = run(['check', 'fake.png']);
  assert.equal(retiredPngInput.status, 2);
  const retiredInputFormat = run(['check', '--stdin', '--input-format', 'png'], 'abc');
  assert.equal(retiredInputFormat.status, 2);
  const badJsonInput = run(['check', '--input-json'], '{bad json');
  assert.equal(badJsonInput.status, 2);
  assert.match(badJsonInput.stderr.toString(), /Invalid JSON passed to --input-json/);
  const bad = run(['render', '--stdin'], 'invalid');
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout.length, 0);
  assert.match(bad.stderr.toString(), /error/);

  const ignored = path.join(temp, '.ashfoxworkspace');
  fs.writeFileSync(ignored, 'invalid workspace deliberately ignored');
  const standaloneDir = path.join(temp, 'standalone');
  fs.mkdirSync(standaloneDir);
  const markerSrc = `ashfox 1
model rune_bricks {
  outputs {
    glb;
    java_block namespace = "demo" path = "props/marker";
  }
  settings { density = 16; forward = north; profile = block; }
  rig contract BlockRig { joint root { parent = none; role = root; channels = rotation; } }
  skeleton BlockSkeleton implements BlockRig { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = BlockSkeleton;
  surface contract BlockSkin { chart block box { coverage = opaque; } material = opaque; }
  surface stone: BlockSkin {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#555963, #777c88, #999faa); dark = (#32353d, #484c57, #616673); rune = #48d1ff; }
      stamp glyph { pixels = ".rr./r..r/r..r/.rr."; r = rune; }
      chart block box { fill = base; roughness = 0.85; grain = soft; pattern gradient { to = dark; axis = y; space = local; soft = 0.25; } pattern border { paint = dark; width = 1px; edges = all; } pattern ao { strength = 0.35; radius = 1u; } face north { stamp glyph { at = (6px, 6px); protect = true; } } }
    }
  }
  component BlockBody {
    requires rig skeleton: BlockRig;
    requires surface skin: BlockSkin;
    bind bone root to skeleton.root;
    geometry { bone root { cube main { origin = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = skin.block; } } }
  }
  use BlockBody as block_mesh { skeleton = BlockRig; skin = stone; }
}`;
  const markerPath = path.join(standaloneDir, 'rune_bricks.ashfox');
  fs.writeFileSync(markerPath, markerSrc);
  const badAncestor = run(['check', markerPath]);
  assert.notEqual(badAncestor.status, 0);
  const isolatedBlockSrc = `ashfox 1
model isolated_block {
  rig contract BlockRig { joint root { parent = none; role = root; channels = rotation; } }
  skeleton BlockSkeleton implements BlockRig { bind root { parent_origin = (0u, 0u, 0u); } }
  surface contract BlockSkin { chart block box { coverage = opaque; } material = opaque; }
  surface stone: BlockSkin {
    material = opaque;
    texture atlas {
      density = 1;
      background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#555963, #777c88, #999faa); }
      chart block box { fill = base; roughness = 0.85; grain = soft; }
    }
  }
  component BlockBody {
    requires rig skeleton: BlockRig;
    requires surface skin: BlockSkin;
    bind bone root to skeleton.root;
    geometry { bone root { cube main { origin = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = skin.block; } } }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = BlockSkeleton;
  use BlockBody as block_mesh { skeleton = BlockRig; skin = stone; }
}`;
  const isolatedMarkerCheck = JSON.parse(
    String(success(run(['check', '--stdin', '--name', 'isolated_block.ashfox'], isolatedBlockSrc))),
  ).result;
  assert.equal(isolatedMarkerCheck.kind, 'model');
  assert.deepEqual(
    success(run(['check', '--stdin', '--name', ''], isolatedBlockSrc)),
    success(run(['check', '--stdin', '--name', 'main.ashfox'], isolatedBlockSrc)),
  );

  fs.unlinkSync(ignored);
  const workspace = path.join(temp, 'workspace', '.ashfoxworkspace');
  fs.mkdirSync(path.dirname(workspace));
  fs.writeFileSync(workspace, '{}');
  checkFlagDiagnostics(workspace, standaloneDir, markerPath);

  const markerCheck = JSON.parse(String(success(run(['check', markerPath])))).result;
  assert.equal(markerCheck.kind, 'model');
  assert.equal(markerCheck.audit.profile, 'block');
  assert.equal(markerCheck.declarations.outputs.length, 2);

  const retiredNode = run(['check', markerPath, '--node', 'root']);
  assert.equal(retiredNode.status, 2);

  const built = JSON.parse(String(success(run(['build', markerPath, '--json'])))).result;
  assert.equal(built.exports.length, 2);
  const glbDir = built.exports.find((e: { id: string }) => e.id.endsWith('_glb')).directory;
  const jbDir = built.exports.find((e: { id: string }) => e.id.endsWith('_java_block')).directory;
  const glb = fs.readFileSync(path.join(glbDir, 'rune_bricks_glb.glb'));
  assert.equal(glb.subarray(0, 4).toString(), 'glTF');
  const jbModel = JSON.parse(
    fs.readFileSync(path.join(jbDir, 'assets/demo/models/block/props/marker.json'), 'utf8'),
  );
  assert.ok(fs.existsSync(path.join(jbDir, 'pack.mcmeta')));
  assert.ok(jbModel.elements.length > 0);
  console.log('5-verb check/build/render hardcut, declared multi-outputs, and retired flags pass');
}
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
