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
              { name: 'goblin_archer', path: 'goblin_archer.ashfox' },
              { name: 'gelatin_slime', path: 'gelatin_slime.ashfox' },
              { name: 'wall_lantern', path: 'wall_lantern.ashfox' },
            ],
            modules: [],
            dependencies: [{ name: 'shared_modules' }],
          },
        },
        {
          name: 'shared_modules',
          root: 'assets/module/goblin',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [],
            modules: [
              { subpath: './goblin_kit', path: 'goblin_kit.ashfox' },
              { subpath: './goblin_archer_kit', path: 'goblin_archer_kit.ashfox' },
              { subpath: './goblin_archer_skins', path: 'goblin_archer_skins.ashfox' },
            ],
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
          name: 'goblin_archer',
          entry: { packageName: 'models', entryName: 'goblin_archer' },
          format: 'glb',
          directory: 'dist/archer',
        },
        {
          name: 'slime_opt',
          entry: { packageName: 'models', entryName: 'gelatin_slime' },
          format: 'glb',
          encoding: 'optimized',
          directory: 'dist/slime_opt',
        },
        {
          name: 'wall_lantern',
          entry: { packageName: 'models', entryName: 'wall_lantern' },
          format: 'glb',
          directory: 'dist/lantern',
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
            { id: 'creature.goblin_archer', source: 'goblin_archer', path: 'models/archer' },
            { id: 'prop.lantern', source: 'wall_lantern', path: 'models/lantern' },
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
    fs.mkdirSync(path.join(wsDir, 'assets/module/goblin'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'showcase/assets/models/goblin_archer.ashfox'),
      path.join(wsDir, 'assets/models/goblin_archer.ashfox'),
    );
    fs.writeFileSync(
      path.join(wsDir, 'assets/models/gelatin_slime.ashfox'),
      fs
        .readFileSync(path.join(REPO_ROOT, 'showcase/assets/models/gelatin_slime.ashfox'), 'utf8')
        .replace('profile = creature;', 'profile = creature; crowd = true; crowd_fps = 30;'),
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, 'showcase/assets/models/wall_lantern.ashfox'),
      path.join(wsDir, 'assets/models/wall_lantern.ashfox'),
    );
    for (const mod of [
      'goblin_kit.ashfox',
      'goblin_archer_kit.ashfox',
      'goblin_archer_skins.ashfox',
    ]) {
      fs.copyFileSync(
        path.join(REPO_ROOT, 'showcase/assets/module/goblin', mod),
        path.join(wsDir, 'assets/module/goblin', mod),
      );
    }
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

    const archerDir = parsedA.result.exports.find((e) => e.id === 'goblin_archer')!.directory;
    const slimeOptDir = parsedA.result.exports.find((e) => e.id === 'slime_opt')!.directory;
    const lanternDir = parsedA.result.exports.find((e) => e.id === 'wall_lantern')!.directory;
    const gameDir = parsedA.result.exports.find((e) => e.id === 'voxel_game')!.directory;

    // 1. Crowd-enabled model emits deterministic .bat.bin + .bat.json (portable & optimized); non-crowd has zero overhead.
    const archerBatJsonPath = path.join(archerDir, 'goblin_archer.bat.json');
    const archerBatBinPath = path.join(archerDir, 'goblin_archer.bat.bin');
    assert.ok(fs.existsSync(archerBatJsonPath), 'missing goblin_archer.bat.json');
    assert.ok(fs.existsSync(archerBatBinPath), 'missing goblin_archer.bat.bin');
    assert.ok(
      fs.existsSync(path.join(slimeOptDir, 'slime_opt.bat.bin')),
      'missing optimized slime_opt.bat.bin',
    );
    assert.ok(
      fs.existsSync(path.join(slimeOptDir, 'slime_opt.bat.json')),
      'missing optimized slime_opt.bat.json',
    );
    assert.equal(fs.existsSync(path.join(lanternDir, 'wall_lantern.bat.bin')), false);
    assert.equal(fs.existsSync(path.join(lanternDir, 'wall_lantern.bat.json')), false);

    const batMeta = JSON.parse(fs.readFileSync(archerBatJsonPath, 'utf8')) as {
      schemaVersion: number;
      boneCount: number;
      texelsPerBone: number;
      width: number;
      height: number;
      fps: number;
      format: string;
      clips: Record<string, { startRow: number; frameCount: number }>;
    };
    const batBinA = fs.readFileSync(archerBatBinPath);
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
    const archerEntry = manifest.assets.find((a) => a.id === 'creature.goblin_archer')!;
    const lanternEntry = manifest.assets.find((a) => a.id === 'prop.lantern')!;
    assert.ok(archerEntry.crowd, 'expected crowd metadata on creature.goblin_archer');
    assert.equal(lanternEntry.crowd, undefined);
    assert.deepEqual(Buffer.from(unzipped[archerEntry.crowd.texture]!), batBinA);
    const texFileRecord = archerEntry.files.find((f) => f.path === archerEntry.crowd!.texture);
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
