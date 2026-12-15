const soundHooksParityConfig = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'sound_hooks_parity',
  packages: [
    {
      name: 'shared',
      root: 'assets/module',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [{ subpath: './audio_hooks', path: 'audio_hooks.ashfox' }],
        dependencies: [],
      },
    },
    {
      name: 'sounds',
      root: 'assets/sounds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'leaf_steps', path: 'leaf_steps.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'steps_wav',
      entry: { packageName: 'sounds', entryName: 'leaf_steps' },
      format: 'wav',
      directory: 'dist/sounds',
    },
  ],
};
import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  readSnapshot,
  readSingleSnapshot,
  readGameAssetManifest,
  runJob,
  verifyCurrent,
} from '@ashfox/asset-build';
import type { JavaResourcePack } from '@ashfox/engine-core';
import { verifyPcm } from '../../../../packages/asset-build/src/bundle/audio';
import type { PackEncoder } from '../../../../packages/asset-build/src/bundle/contract';
import { compileJavaPack } from '../../../../packages/asset-build/src/packs/minecraft/compile';
import { digest, json } from '../../../../packages/asset-build/src/shared/digest';
import { sealObservation } from '../../src/observe/prepare';
import { prepareWorker } from '../../src/observe/worker';
const root = path.resolve(__dirname, '../../../..');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-sound-dsl-'));
const success = async (...args: string[]) => {
  const child = await commandOutput([...args]);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return JSON.parse(child.stdout);
};
const compileDirectJava = (
  pack: JavaResourcePack,
  bundle: ReturnType<typeof verifyCurrent>,
  encoder: PackEncoder,
) => {
  const assets = bundle.catalog.assets.filter((asset) => asset.kind === 'sound');
  const artifacts = assets.flatMap((asset) =>
    asset.files.map((file) => ({
      path: file.path,
      bytes: fs.readFileSync(path.join(bundle.bundlePath, file.path)),
    })),
  );
  return compileJavaPack(pack, assets, artifacts, [], encoder);
};

const assertJavaLoopRejection = async (configPath: string, buildDirectory: string) => {
  const { config } = readSnapshot(configPath);
  const pack = config.packs?.[0];
  assert.ok(pack?.format === 'minecraft_java');
  const prior = verifyCurrent(buildDirectory);
  const expected = {
    code: 'sound.loop.target',
    message: 'wind_tunnel: Minecraft sound events do not support loop playback',
  };
  const encoder: PackEncoder = {
    fingerprint: 'loop-rejection-test',
    encode: async () => assert.fail('Java loop rejection must precede encoding'),
  };
  for (const variants of ['all', [{ id: 'base', weight: 1 }]] as const) {
    const request = { ...pack, sounds: pack.sounds.map((sound) => ({ ...sound, variants })) };
    fs.writeFileSync(configPath, JSON.stringify({ ...config, packs: [request] }));
    const minecraft = await commandOutput(['build', configPath, '--json']);
    assert.equal(minecraft.status, 1);
    assert.deepEqual(JSON.parse(minecraft.stdout).diagnostics, [
      { severity: 'error', ...expected },
    ]);
    await assert.rejects(compileDirectJava(request, prior, encoder), expected);
    assert.equal(verifyCurrent(buildDirectory).bundleHash, prior.bundleHash);
  }
  return pack;
};

const assertJavaOneshotAccepted = async (pack: JavaResourcePack) => {
  const directory = path.join(temp, 'oneshot');
  fs.mkdirSync(directory);
  const input = path.join(directory, 'leaf_steps.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'), input);
  const base = readSingleSnapshot(input).config;
  const request: JavaResourcePack = {
    ...pack,
    sounds: pack.sounds.map((sound) => ({
      ...sound,
      source: 'leaf_steps',
      id: 'demo:leaf_steps',
      channels: 'stereo',
    })),
  };
  const configPath = path.join(directory, '.ashfoxworkspace');
  const buildDirectory = 'dist/build';
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ...base,
      build: { ...base.build, directory: buildDirectory },
      exports: base.exports.map((entry) => ({ ...entry, directory: 'dist/sounds' })),
      packs: [request],
    }),
  );
  const built = (await success('build', configPath, '--json')).result;
  const bundle = verifyCurrent(path.join(directory, buildDirectory));
  assert.equal(bundle.bundleHash, built.bundleHash);
  const encoded: Uint8Array[] = [];
  const files = await compileDirectJava(request, bundle, {
    fingerprint: 'oneshot-test',
    encode: async (wav) => {
      encoded.push(wav);
      return wav;
    },
  });
  assert.equal(encoded.length, 2);
  assert.equal(files.filter((file) => file.path.endsWith('.ogg')).length, 2);
};

const assertSoundCacheRecovery = async (dir: string, assertParity: () => Promise<void>) => {
  const cache = path.join(dir, '.ashfox-cache');
  const entries = fs.readdirSync(cache).map((name) => path.join(cache, name));
  const prep = entries
    .filter((file) => file.endsWith('.json'))
    .find((file) => Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')), 'hooksJson'));
  const binaries = entries.filter((file) => file.endsWith('.bin'));
  assert.ok(prep);
  assert.equal(binaries.length, 1);
  const binary = binaries[0]!;
  const clean = fs.readFileSync(prep, 'utf8');
  const compiled = fs.readFileSync(binary);
  const offset = 16 + compiled.readUInt32LE(12) * 4;
  const meta = JSON.parse(compiled.toString('utf8', offset, offset + compiled.readUInt32LE(8)));
  assert.ok(!Object.hasOwn(meta, 'hooksJson'), 'synthesis cache must own only sound data');
  const prepared = JSON.parse(clean);
  const document = JSON.parse(prepared.hooksJson);
  const malformed = [
    'not JSON',
    json({ ...document, assetId: 'wrong' }),
    json({ ...document, extra: true }),
    json({ ...document, meta: [{ ...document.meta[0], props: { radius: {} } }] }),
    json({ ...document, meta: [] }),
  ];
  for (const evict of [false, true]) {
    for (const hooksJson of [...malformed, null]) {
      // Re-seal malformed documents to exercise structural validation independently of integrity.
      const hooksHash = hooksJson === null ? prepared.hooksHash : digest(json(hooksJson));
      fs.writeFileSync(prep, JSON.stringify({ ...prepared, hooksJson, hooksHash }));
      const inode = fs.statSync(binary).ino;
      if (evict) fs.rmSync(binary);
      await assertParity();
      assert.equal(fs.readFileSync(prep, 'utf8'), clean);
      assert.deepEqual(fs.readFileSync(binary), compiled);
      if (!evict) assert.equal(fs.statSync(binary).ino, inode, 'WAV cache must remain warm');
    }
  }
};

const assertSoundColdWarmParity = async () => {
  const dir = path.join(temp, 'sound_hooks_parity');
  fs.mkdirSync(path.join(dir, 'assets/module'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/sounds'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'assets/module/audio_hooks.ashfox'),
    'ashfox 1\nmodule audio_hooks {\n  export schema AiHearing : meta { field radius : float(0..120); }\n}\n',
  );
  const stepsSource = fs
    .readFileSync(path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'), 'utf8')
    .replace(
      'sound leaf_steps {',
      'sound leaf_steps {\n  import "../module/audio_hooks.ashfox" as ah;',
    )
    .replace(
      /\n\}\s*$/,
      '\n  meta hearing : ah.AiHearing { target = leaf_steps; radius = 24; }\n}\n',
    );
  fs.writeFileSync(path.join(dir, 'assets/sounds/leaf_steps.ashfox'), stepsSource);
  const wsPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(wsPath, JSON.stringify(soundHooksParityConfig));
  const readArtifacts = (exportDir: string) => ({
    baseWav: fs.readFileSync(path.join(exportDir, 'steps_wav/base.wav')),
    altWav: fs.readFileSync(path.join(exportDir, 'steps_wav/alternate.wav')),
    hooks: fs.readFileSync(path.join(exportDir, 'steps_wav.hooks.json')),
  });
  const cold = (await success('build', wsPath, '--json')).result;
  const coldFiles = readArtifacts(cold.exports[0].directory);
  const assertParity = async (json = false) => {
    fs.rmSync(path.join(dir, 'dist'), { recursive: true, force: true });
    const warm = (await success('build', wsPath, ...(json ? ['--json'] : []))).result;
    assert.equal(warm.bundleHash, cold.bundleHash);
    assert.deepEqual(readArtifacts(warm.exports[0].directory), coldFiles);
  };
  await assertParity(true);
  // Seed the recovery matrix with the same compiler that will repair the entries.
  fs.rmSync(path.join(dir, '.ashfox-cache'), { recursive: true });
  await assertParity();
  await assertSoundCacheRecovery(dir, assertParity);
};

const main = async () => {
  const input = path.join(temp, 'wind_tunnel.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/sounds/wind_tunnel.ashfox'), input);
  const capabilities = (await success('doctor', '--json')).result.sound;
  assert.ok(capabilities.features.includes('loops'));
  assert.equal(capabilities.output, 'fixed-gain');
  const inspection = (await success('check', input)).result;
  const details = inspection.variants ?? inspection;
  assert.ok(JSON.stringify(details).includes('174720'));
  const directBuilt = (await success('build', input, '--json')).result;
  const output = path.join(directBuilt.exports[0].directory, 'wind_tunnel/base.wav');
  verifyPcm(fs.readFileSync(output), 174720, 2);
  const baseConfig = readSnapshot(input).config;
  const config = {
    ...baseConfig,
    build: { ...baseConfig.build, directory: 'dist/workspace-build' },
    exports: baseConfig.exports.map((entry) => ({
      ...entry,
      directory: 'dist/workspace-exports',
    })),
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: false,
        audio: 'wav',
        unitsPerMeter: 16,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: [{ id: 'sfx.wind', source: 'wind_tunnel', path: 'sounds/wind' }],
      },
    ],
  };
  const configPath = path.join(temp, '.ashfoxworkspace');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const built = (await success('build', configPath, '--json')).result;
  const manifest = JSON.parse(
    fs.readFileSync(path.join(built.bundlePath, 'assets/game/game-assets/assets.json'), 'utf8'),
  );
  const sound = readGameAssetManifest(manifest).assets[0];
  assert.equal(sound.kind, 'sound');
  if (sound.kind !== 'sound') throw new Error('Expected sound');
  for (const variant of sound.variants) {
    assert.equal(variant.frames, 174720);
    assert.equal(variant.durationSeconds, 3.64);
    assert.deepEqual(variant.playback, { kind: 'loop', startFrame: 0, endFrame: 174720 });
    assert.equal(variant.stream, true);
    verifyPcm(
      fs.readFileSync(path.join(built.bundlePath, 'assets/game/game-assets', variant.file)),
      variant.frames,
      2,
    );
  }
  await success('check', path.join(temp, config.build.directory), '--json');
  const bad = structuredClone(manifest);
  bad.assets[0].variants[0].playback.endFrame--;
  assert.throws(() => readGameAssetManifest(bad), /playback/);
  const old = structuredClone(manifest);
  delete old.assets[0].variants[0].playback;
  assert.throws(
    () => readGameAssetManifest(old),
    /Game manifest: assets\[0\]\.variants\[0\] is missing required field 'playback'/,
  );
  const mismatched = structuredClone(manifest);
  mismatched.assets[0].variants[0].frames++;
  assert.throws(() => readGameAssetManifest(mismatched), /variant/);
  config.packs[0].audio = 'ogg';
  fs.writeFileSync(configPath, JSON.stringify(config));
  const builtOgg = (await success('build', configPath, '--json')).result;
  const oggManifest = JSON.parse(
    fs.readFileSync(path.join(builtOgg.bundlePath, 'assets/game/game-assets/assets.json'), 'utf8'),
  );
  const oggSound = readGameAssetManifest(oggManifest).assets[0];
  assert.equal(oggSound.kind, 'sound');
  if (oggSound.kind !== 'sound') throw new Error('Expected sound');
  assert.equal(oggSound.codec, 'ogg');
  for (const variant of oggSound.variants) {
    assert.equal(variant.sampleRate, 48000);
    assert.equal(variant.playback.kind, 'loop');
    assert.equal(variant.stream, true);
    if (variant.playback.kind === 'loop') {
      assert.equal(variant.playback.startFrame, 0);
      assert.equal(variant.playback.endFrame, 174720);
    }
  }
  await success('check', path.join(temp, config.build.directory), '--json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ ...config, packs: [{ ...config.packs[0], audio: 'wav' }] }),
  );
  assert.equal((await success('build', configPath, '--json')).result.bundleHash, built.bundleHash);
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ...config,
      packs: [
        {
          name: 'minecraft',
          format: 'minecraft_java',
          directory: 'dist/minecraft',
          minecraftVersion: '26.2',
          metadata: {
            format: 'range',
            minFormat: [88, 0],
            maxFormat: [88, 0],
            description: 'Loop rejection',
          },
          itemDefinitions: 'modern',
          archive: false,
          icon: null,
          models: [],
          items: [],
          sounds: [
            {
              source: 'wind_tunnel',
              id: 'demo:fire',
              replace: true,
              subtitle: null,
              volume: 1,
              pitch: 1,
              stream: false,
              channels: 'mono',
              variants: 'all',
            },
          ],
        },
      ],
    }),
  );
  const javaPack = await assertJavaLoopRejection(
    configPath,
    path.join(temp, config.build.directory),
  );
  await assertJavaOneshotAccepted(javaPack);
  assert.equal(
    (await success('check', path.join(temp, config.build.directory), '--json')).result.bundleHash,
    built.bundleHash,
  );

  // A controlled worker changes the file after the parent seals its snapshot.
  const staleWorker = path.join(temp, 'stale.cjs');
  fs.writeFileSync(
    staleWorker,
    `const { parentPort, workerData } = require('node:worker_threads');
    require('node:fs').appendFileSync(
      workerData.observe.snapshot.input,
      '\\n// changed while compiling\\n',
    );
    parentPort.postMessage({ ok: true, value: { kind: 'sound', revision: 'candidate', files: [] } });`,
  );
  const staleSealed = sealObservation({ file: input });
  const staleSignal = new AbortController().signal;
  const staleRun = prepareWorker(staleWorker, staleSealed, staleSignal, undefined, input);
  await assert.rejects(staleRun, /Source changed during compilation/);
  verifyPcm(fs.readFileSync(output), 174720, 2);

  // Cancellation must interrupt CPU work and join it before acknowledging abort.
  const blockedWorker = path.join(temp, 'blocked.cjs');
  fs.writeFileSync(
    blockedWorker,
    `const { workerData } = require('node:worker_threads');
    const state = new Int32Array(workerData);
    Atomics.store(state, 0, 1);
    while (true) Atomics.wait(state, 1, 0, 1000);`,
  );
  const state = new Int32Array(new SharedArrayBuffer(8)),
    controller = new AbortController();
  const pending = runJob(blockedWorker, state.buffer, controller.signal);
  const cancellation = assert.rejects(pending, /Compilation cancelled/);
  const deadline = performance.now() + 5000;
  while (!Atomics.load(state, 0) && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 2));
  const ready = Atomics.load(state, 0),
    abortTime = performance.now();
  controller.abort();
  await cancellation;
  assert.equal(ready, 1, 'worker must enter CPU work before cancellation');
  assert.ok(
    performance.now() - abortTime <= 250,
    'CPU cancellation must terminate and join within 250 ms',
  );

  fs.rmSync(configPath);
  const budgetInput = path.join(temp, 'budget.ashfox');
  const budgetSource = `ashfox 1
sound budget {
  profile = ambient;
  duration = 29s;
  sample_rate = 48000hz;
  channels = 1;
  seed = 1;
  voice wind : noise { color = pink; highpass = 20hz; lowpass = 2000hz; gain = 0.1; }
  seq s { step e { voice = wind; at = 0s; duration = 29s; } }
  variants { ${Array.from({ length: 8 }, (_, i) => `v_${i} = ${i + 1};`).join(' ')} }
  loop { at = 0s..29s; xfade = 80ms; }
  master { gain = -24db; peak = -3db; }
}`;
  fs.writeFileSync(budgetInput, budgetSource);
  assert.equal((await success('check', budgetInput, '--json')).result.products[0].kind, 'sound');
  const combined = structuredClone(readSnapshot(budgetInput).config);
  const secondPath = 'budget_second.ashfox';
  const thirdPath = 'budget_third.ashfox';
  const combinedConfig = {
    ...combined,
    include: ['budget.ashfox', secondPath, thirdPath],
    packages: combined.packages.map((p) => ({
      ...p,
      manifest: {
        ...p.manifest,
        entries: [
          ...p.manifest.entries,
          { name: 'budget_second', path: secondPath },
          { name: 'budget_third', path: thirdPath },
        ],
      },
    })),
  };
  // If rendering starts before aggregate validation, the first entry fails as
  // silent instead of reporting the workspace budget for the complete inputs.
  fs.writeFileSync(budgetInput, budgetSource.replace('gain = 0.1;', 'gain = 0;'));
  fs.writeFileSync(
    path.join(temp, secondPath),
    budgetSource
      .replace('sound budget {', 'sound budget_second {')
      .replaceAll('wind', 'breeze')
      .replaceAll('seq s {', 'seq s_two {')
      .replace('lowpass = 2000hz;', 'lowpass = 1800hz;')
      .replaceAll('29s', '30s'),
  );
  fs.writeFileSync(
    path.join(temp, thirdPath),
    budgetSource
      .replace('sound budget {', 'sound budget_third {')
      .replaceAll('wind', 'gust')
      .replaceAll('seq s {', 'seq s_three {')
      .replace('lowpass = 2000hz;', 'lowpass = 1600hz;')
      .replaceAll('29s', '28s'),
  );
  const combinedPath = configPath;
  fs.writeFileSync(combinedPath, JSON.stringify(combinedConfig));
  const overBudget = await commandOutput(['check', combinedPath, '--json']);
  assert.notEqual(overBudget.status, 0);
  assert.match(overBudget.stdout, /sound workspace budget/);
  assert.doesNotMatch(overBudget.stdout, /silent output/);
  fs.rmSync(combinedPath);
  const legacy = fs
    .readFileSync(input, 'utf8')
    .replace('seq phrase {', 'voices = []; seq phrase {');
  fs.writeFileSync(input, legacy);
  const rejected = await commandOutput(['check', input, '--json']);
  assert.notEqual(rejected.status, 0);
  const [issue] = JSON.parse(rejected.stdout).diagnostics;
  assert.equal(issue.code, 'sound.syntax');
  assert.match(issue.message, /unknown recipe field "voices"/);
  assert.equal(issue.location.span.start.offset, legacy.indexOf('voices = []'));
  await assertSoundColdWarmParity();
  console.log('Sound DSL tests passed');
};
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }));
