'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { BuildFailure, createVorbisEncoder, decodeVorbis } from '@ashfox/asset-build';
import { decodeCanonicalPcm16Samples, encodeWav, measure } from '@ashfox/audio-core';
import type { JavaResourcePack } from '@ashfox/engine-core';
import type { CatalogAsset } from '../../../../packages/asset-build/src/bundle/contract';
import { compileJavaPack } from '../../../../packages/asset-build/src/packs/minecraft/compile';
import { digest } from '../../../../packages/asset-build/src/shared/digest';
import { unzipSync } from 'fflate';
const root = path.resolve(__dirname, '../../../..'),
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-packaudio-'));
const project = path.join(temp, 'project'),
  config = path.join(project, '.ashfoxworkspace');
const executable = path.join(__dirname, '../../dist/ashfox.cjs');
fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/sounds'), { recursive: true });
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
  path.join(project, 'assets/sprites/seed_pouch.ashfox'),
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'),
  path.join(project, 'assets/sounds/leaf_steps.ashfox'),
);
const original: Record<string, any> = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'packaudio-test',
  packages: [
    {
      name: 'sprites',
      root: 'assets/sprites',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'seed_pouch', path: 'seed_pouch.ashfox' }],
        modules: [],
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
  ignore: ['assets/drafts/**'],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'seed_pouch',
      entry: { packageName: 'sprites', entryName: 'seed_pouch' },
      format: 'png',
      directory: 'dist/sprites',
    },
    {
      name: 'leaf_steps',
      entry: { packageName: 'sounds', entryName: 'leaf_steps' },
      format: 'wav',
      directory: 'dist/sounds',
    },
  ],
  packs: [
    {
      name: 'game_pack',
      format: 'minecraft_java',
      directory: 'dist/pack',
      minecraftVersion: '26.2',
      metadata: {
        format: 'range',
        minFormat: [88, 0],
        maxFormat: [88, 0],
        description: 'Audio pack test',
      },
      itemDefinitions: 'modern',
      archive: true,
      icon: 'seed_pouch',
      models: [],
      items: [{ source: 'seed_pouch', id: 'demo:seed_pouch', parent: 'handheld' }],
      sounds: [
        {
          source: 'leaf_steps',
          id: 'demo:combat.leaf_steps',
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
};
fs.writeFileSync(config, JSON.stringify(original, null, 2));
const run = (command: string, input = config, env = process.env) => {
  const child = spawnSync(process.execPath, [executable, command, input, '--json'], {
    encoding: 'utf8',
    timeout: 120000,
    env,
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, null, child.stderr);
  return JSON.parse(String(child.stdout));
};
const success = (r: ReturnType<typeof run>) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.result;
};
const write = (value: unknown) => fs.writeFileSync(config, JSON.stringify(value));

const opposedFixture = (): {
  readonly wav: Uint8Array;
  readonly file: string;
  readonly asset: CatalogAsset;
} => {
  const rate = 48000;
  const pcm = new Float64Array(rate * 2);
  for (let i = 0; i < rate; i += 1) {
    const sample = Math.round(9000 * Math.sin((2 * Math.PI * (i % 48)) / 48)) / 32767;
    pcm[i * 2] = sample;
    pcm[i * 2 + 1] = -sample;
  }
  const wav = encodeWav(pcm, rate, 2);
  const file = 'assets/opposed/a.wav';
  const asset: CatalogAsset = {
    id: 'opposed',
    kind: 'sound',
    directory: 'sounds',
    files: [{ path: file, sha256: digest(wav), byteLength: wav.length }],
    metadata: {
      variants: [
        {
          id: 'a',
          frames: rate,
          channels: 2,
          sampleRate: rate,
          playback: { kind: 'oneshot' },
          ...measure(pcm, 2),
        },
      ],
    },
  };
  return { wav, file, asset };
};

const checkCancelledDownmix = async (): Promise<void> => {
  const { wav, file, asset } = opposedFixture();
  const sound = {
    source: 'opposed',
    id: 'demo:opposed',
    replace: false,
    subtitle: null,
    volume: 1,
    pitch: 1,
    stream: false,
    variants: 'all',
  } as const;
  const pack: JavaResourcePack = {
    name: 'opposed',
    format: 'minecraft_java',
    directory: 'pack',
    minecraftVersion: '26.2',
    metadata: { format: 'range', minFormat: [88, 0], maxFormat: [88, 0], description: 'Opposed' },
    itemDefinitions: 'modern',
    archive: false,
    icon: null,
    models: [],
    items: [],
    sounds: [{ ...sound, channels: 'mono' }],
  };
  const encoded: Uint8Array[] = [];
  const encoder = {
    fingerprint: 'test',
    encode: async (input: Uint8Array) => {
      encoded.push(input);
      return input;
    },
  };
  const build = (request: JavaResourcePack) =>
    compileJavaPack(request, [asset], [{ path: file, bytes: wav }], [], encoder);
  let message: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(
      () => build(pack),
      (error: unknown) => {
        assert.ok(error instanceof BuildFailure);
        assert.equal(error.code, 'pack.downmix');
        assert.match(
          error.message,
          /^opposed: mono downmix cannot keep the source loudness: .*no measurable loudness/,
        );
        if (message !== undefined) assert.equal(error.message, message);
        message = error.message;
        return true;
      },
    );
  }
  assert.equal(encoded.length, 0, 'reject before calling the encoder');
  await build({ ...pack, sounds: [{ ...sound, channels: 'stereo' }] });
  assert.equal(encoded.length, 1);
  assert.equal(encoded[0], wav, 'explicit stereo bypasses downmix and preserves the source');
  assert.equal(decodeCanonicalPcm16Samples(encoded[0]!).channels, 2);
};

const main = async () => {
  await checkCancelledDownmix();
  const first = success(run('build'));
  const pack = first.exports.find((e: { id: string }) => e.id === 'game_pack'),
    files = unzipSync(fs.readFileSync(path.join(pack.directory, 'game_pack.zip')));
  const definitions = JSON.parse(String(Buffer.from(files['assets/demo/sounds.json']).toString()));
  const event = definitions['combat.leaf_steps'];
  assert.equal(event.replace, true);
  assert.equal(event.sounds.length, 2);
  for (const sound of event.sounds) {
    const [namespace, name] = sound.name.split(':');
    const ogg = files[`assets/${namespace}/sounds/${name}.ogg`];
    assert.equal(Buffer.from(ogg.subarray(0, 4)).toString(), 'OggS');
    const decoded = await decodeVorbis(ogg);
    assert.equal(decoded.sample_rate, 48000);
    assert.equal(
      decoded.channels,
      1,
      'Java sounds default to mono so Minecraft can spatialize them',
    );
    assert.ok(decoded.samples.length > 0);
    for (const sample of decoded.samples) assert.ok(Math.abs(sample) < 1);
  }
  assert.equal(
    success(run('build')).bundleHash,
    first.bundleHash,
    'OGG serial and ZIP timestamps must be deterministic',
  );
  const cold = path.join(temp, 'cold');
  fs.cpSync(project, cold, { recursive: true, filter: (p) => !p.split(path.sep).includes('dist') });
  assert.equal(
    success(run('build', path.join(cold, '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
  );
  success(run('check', path.join(project, 'dist/build')));
  const current = path.join(project, 'dist/build/current.json'),
    pointer = fs.readFileSync(current);
  assert.equal(
    success(run('build', config, { ...process.env, PATH: '' })).bundleHash,
    first.bundleHash,
    'Built-in WASM Vorbis must succeed deterministically without external PATH tools',
  );
  assert.deepEqual(fs.readFileSync(current), pointer);
  const invalid = structuredClone(original);
  invalid.packs[0].sounds[0].variants = [{ id: 'missing', weight: 1 }];
  write(invalid);
  assert.equal(run('check').ok, false);
  assert.equal(run('build').ok, false);
  assert.deepEqual(fs.readFileSync(current), pointer);
  write(original);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => createVorbisEncoder(aborted.signal), /Encoding cancelled/);
  const midController = new AbortController();
  const midEncoder = await createVorbisEncoder(midController.signal);
  const longWav = encodeWav(new Float64Array(48000 * 2), 48000, 1);
  setImmediate(() => midController.abort());
  await assert.rejects(() => midEncoder.encode(longWav), /Encoding cancelled/);
  assert.deepEqual(fs.readFileSync(current), pointer);
  assert.equal(fs.existsSync(path.join(project, 'dist/pack/.writer')), false);
  const selected = structuredClone(original);
  const variant = event.sounds[0].name.split('/').at(-1);
  selected.packs[0].sounds[0].variants = [{ id: variant, weight: 3 }];
  selected.packs[0].sounds[0].volume = 0.5;
  selected.packs[0].sounds[0].pitch = 1.2;
  selected.packs[0].sounds[0].stream = true;
  selected.packs[0].sounds[0].subtitle = 'demo.subtitle.hit';
  delete selected.packs[0].sounds[0].channels;
  write(selected);
  assert.equal(run('check').ok, false, 'pack sound channel layout is required');
  selected.packs[0].sounds[0].channels = 'surround';
  write(selected);
  assert.equal(run('check').ok, false, 'unknown pack sound channel layout must fail');
  selected.packs[0].sounds[0].channels = 'stereo';
  write(selected);
  const second = success(run('build')).exports.find((e: { id: string }) => e.id === 'game_pack');
  const stereoOgg = fs.readFileSync(
    path.join(
      second.directory,
      `resource-pack/assets/demo/sounds/combat.leaf_steps/${variant}.ogg`,
    ),
  );
  assert.equal((await decodeVorbis(stereoOgg)).channels, 2, 'explicit stereo keeps both channels');
  const settings = JSON.parse(
    String(fs.readFileSync(path.join(second.directory, 'resource-pack/assets/demo/sounds.json'))),
  )['combat.leaf_steps'];
  assert.equal(settings.sounds.length, 1);
  assert.equal(settings.sounds[0].weight, 3);
  assert.equal(settings.sounds[0].volume, 0.5);
  assert.equal(settings.sounds[0].pitch, 1.2);
  assert.equal(settings.sounds[0].stream, true);
  assert.equal(settings.subtitle, 'demo.subtitle.hit');
  selected.packs.push({
    name: 'engine',
    format: 'game_assets',
    directory: 'dist/engine',
    archive: false,
    audio: 'ogg',
    unitsPerMeter: 1,
    pixelsPerUnit: 16,
    spriteFilter: 'nearest',
    assets: [{ id: 'sound.hit', source: 'leaf_steps', path: 'audio/hit' }],
  });
  write(selected);
  const engine = success(run('build')).exports.find((e: { id: string }) => e.id === 'engine');
  const manifest = JSON.parse(
    String(fs.readFileSync(path.join(engine.directory, 'game-assets/assets.json'))),
  );
  assert.equal(manifest.assets[0].codec, 'ogg');
  assert.equal(manifest.assets[0].variants.length, 2);
  for (const v of manifest.assets[0].variants)
    assert.equal(
      fs.readFileSync(path.join(engine.directory, 'game-assets', v.file)).toString('ascii', 0, 4),
      'OggS',
    );
  success(run('check', path.join(project, 'dist/build')));
  console.log(
    'audio packs: real WASM Vorbis decode, exact references, cold reproducibility, variant settings, empty PATH build and abort handling ok',
  );
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
