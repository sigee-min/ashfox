import { BEDROCK_ACTOR_SOURCE } from './support/actor';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { unzipSync } from 'fflate';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const runCli = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });

const makeWorkspaceConfig = (): string =>
  JSON.stringify(
    {
      format: 'ashfox-workspace',
      version: 2,
      name: 'crowd_bat_cli_test',
      packages: [
        {
          name: 'models',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [
              { name: 'tideline_heron', path: 'tideline_heron.ashfox' },
              { name: 'climbing_gecko', path: 'climbing_gecko.ashfox' },
              { name: 'bedrock_actor', path: 'bedrock_actor.ashfox' },
            ],
            modules: [{ subpath: './finish', path: 'finishes/climbing_gecko.ashfox' }],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      sdk: ['three', 'unity', 'godot'],
      exports: [
        {
          name: 'tideline_heron',
          entry: { packageName: 'models', entryName: 'tideline_heron' },
          format: 'glb',
          directory: 'dist/heron',
        },
        {
          name: 'gecko_opt',
          entry: { packageName: 'models', entryName: 'climbing_gecko' },
          format: 'glb',
          directory: 'dist/gecko_opt',
        },
        {
          name: 'bedrock_actor',
          entry: { packageName: 'models', entryName: 'bedrock_actor' },
          format: 'glb',
          directory: 'dist/statue',
        },
      ],
      packs: [
        {
          name: 'voxel_game',
          format: 'game_assets',
          directory: 'dist/game',
          archive: true,
          audio: 'wav',
          unitsPerMeter: 1,
          pixelsPerUnit: 16,
          spriteFilter: 'nearest',
          assets: [
            { id: 'creature.tideline_heron', source: 'tideline_heron', path: 'models/heron' },
            { id: 'prop.statue', source: 'bedrock_actor', path: 'models/statue' },
          ],
        },
      ],
    },
    null,
    2,
  );

const main = (): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-crowdbat-'));
  try {
    const wsDir = path.join(temp, 'ws');
    fs.mkdirSync(path.join(wsDir, 'assets/models'), { recursive: true });
    const models = path.join(REPO_ROOT, 'docs/showcase/assets/models');
    fs.mkdirSync(path.join(wsDir, 'assets/models/finishes'));
    for (const file of ['climbing_gecko.ashfox', 'finishes/climbing_gecko.ashfox']) {
      fs.copyFileSync(path.join(models, file), path.join(wsDir, 'assets/models', file));
    }
    fs.writeFileSync(
      path.join(wsDir, 'assets/models/tideline_heron.ashfox'),
      fs
        .readFileSync(path.join(models, 'tideline_heron.ashfox'), 'utf8')
        .replace('crowd = true;', 'crowd = true; crowd_fps = 30;'),
    );
    fs.writeFileSync(path.join(wsDir, 'assets/models/bedrock_actor.ashfox'), BEDROCK_ACTOR_SOURCE);
    const wsPath = path.join(wsDir, '.ashfoxworkspace');
    fs.writeFileSync(wsPath, makeWorkspaceConfig());

    const buildA = runCli('build', wsPath, '--json');
    assert.equal(buildA.status, 0, buildA.stdout + buildA.stderr);
    const parsedA = JSON.parse(buildA.stdout) as {
      ok: boolean;
      result: {
        bundleHash: string;
        exports: Array<{ id: string; directory: string }>;
      };
    };
    assert.equal(parsedA.ok, true);

    const heronDir = parsedA.result.exports.find((e) => e.id === 'tideline_heron')!.directory;
    const geckoOptDir = parsedA.result.exports.find((e) => e.id === 'gecko_opt')!.directory;
    const statueDir = parsedA.result.exports.find((e) => e.id === 'bedrock_actor')!.directory;
    const gameDir = parsedA.result.exports.find((e) => e.id === 'voxel_game')!.directory;

    // 1. Crowd-enabled model emits deterministic .bat.bin + .bat.json (portable & optimized); non-crowd has zero overhead.
    const heronBatJsonPath = path.join(heronDir, 'tideline_heron.bat.json');
    const heronBatBinPath = path.join(heronDir, 'tideline_heron.bat.bin');
    assert.ok(fs.existsSync(heronBatJsonPath), 'missing tideline_heron.bat.json');
    assert.ok(fs.existsSync(heronBatBinPath), 'missing tideline_heron.bat.bin');
    assert.ok(
      fs.existsSync(path.join(geckoOptDir, 'gecko_opt.bat.bin')),
      'missing optimized gecko_opt.bat.bin',
    );
    assert.ok(
      fs.existsSync(path.join(geckoOptDir, 'gecko_opt.bat.json')),
      'missing optimized gecko_opt.bat.json',
    );
    assert.equal(fs.existsSync(path.join(statueDir, 'bedrock_actor.bat.bin')), false);
    assert.equal(fs.existsSync(path.join(statueDir, 'bedrock_actor.bat.json')), false);

    const batMeta = JSON.parse(fs.readFileSync(heronBatJsonPath, 'utf8')) as {
      schemaVersion: number;
      boneCount: number;
      texelsPerBone: number;
      width: number;
      height: number;
      fps: number;
      format: string;
      clips: Record<string, { startRow: number; frameCount: number }>;
    };
    const batBinA = fs.readFileSync(heronBatBinPath);
    assert.equal(batMeta.schemaVersion, 1);
    assert.equal(batMeta.format, 'rgba16f');
    assert.equal(batMeta.fps, 30);
    assert.equal(batMeta.width, batMeta.boneCount * 3);
    assert.equal(batBinA.length, batMeta.width * batMeta.height * 8);
    assert.ok(Object.keys(batMeta.clips).length > 0);

    // 2. game_assets pack embeds .bat.bin/.bat.json and valid crowd manifest entry.
    const zipBytes = fs.readFileSync(path.join(gameDir, 'voxel_game.zip'));
    const unzipped = unzipSync(zipBytes);
    const manifest = JSON.parse(Buffer.from(unzipped['assets.json']!).toString('utf8')) as {
      assets: Array<{
        id: string;
        crowd?: {
          texture: string;
          meta: string;
          width: number;
          height: number;
          boneCount: number;
        };
        files: Array<{ path: string; sha256: string; byteLength: number }>;
      }>;
    };
    const heronEntry = manifest.assets.find((a) => a.id === 'creature.tideline_heron')!;
    const statueEntry = manifest.assets.find((a) => a.id === 'prop.statue')!;
    assert.ok(heronEntry.crowd, 'expected crowd metadata on creature.tideline_heron');
    assert.equal(statueEntry.crowd, undefined);
    assert.deepEqual(Buffer.from(unzipped[heronEntry.crowd.texture]!), batBinA);
    const texFileRecord = heronEntry.files.find((f) => f.path === heronEntry.crowd!.texture);
    assert.ok(texFileRecord);
    assert.equal(crypto.createHash('sha256').update(batBinA).digest('hex'), texFileRecord.sha256);

    // 3. Generated 3-engine SDKs include createCrowd / CreateCrowd / create_crowd.
    const sdkDir = path.join(wsDir, 'dist/build/sdk');
    assert.match(fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8'), /createCrowd\(/);
    assert.match(fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8'), /CreateCrowd\(/);
    assert.match(
      fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8'),
      /func create_crowd\(/,
    );

    // 4. Cold rebuild produces bit-for-bit identical BAT and bundleHash.
    const coldDir = path.join(temp, 'cold');
    fs.cpSync(wsDir, coldDir, {
      recursive: true,
      filter: (p) => !p.split(path.sep).includes('dist'),
    });
    const buildB = runCli('build', path.join(coldDir, '.ashfoxworkspace'), '--json');
    assert.equal(buildB.status, 0, buildB.stdout + buildB.stderr);
    const parsedB = JSON.parse(buildB.stdout) as { result: { bundleHash: string } };
    assert.equal(parsedB.result.bundleHash, parsedA.result.bundleHash);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
