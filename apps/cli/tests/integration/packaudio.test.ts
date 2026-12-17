'use strict';
import {
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  success,
  workspaceReport,
  writeWorkspace,
} from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  BuildFailure,
  createVorbisEncoder,
  decodeVorbis,
  readGameAssetManifest,
  readSnapshot,
  readVorbisComments,
} from '@ashfox/asset-build';
import { decodeCanonicalPcm16Samples, encodeWav, measure } from '@ashfox/audio-core';
import type { JavaResourcePack } from '@ashfox/engine-core';
import type { CatalogAsset } from '../../../../packages/asset-build/src/bundle/contract';
import { compileJavaPack } from '../../../../packages/asset-build/src/packs/minecraft/compile';
import { digest } from '../../../../packages/asset-build/src/shared/digest';
import { unzipSync } from 'fflate';
const root = REPO_ROOT,
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-packaudio-'));
const project = path.join(temp, 'project');
const config = writeWorkspace(project, {
  name: 'packaudio-test',
  packages: [
    pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
    pkgSpec({ name: 'sounds', root: 'assets/sounds', entries: ['leaf_steps'] }),
  ],
  ignore: ['assets/drafts/**'],
  exports: [
    exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites'),
    exportSpec('leaf_steps', 'sounds', 'leaf_steps', 'wav', 'dist/sounds'),
  ],
  showcaseCopies: ['sprites/seed_pouch.ashfox', 'sounds/leaf_steps.ashfox'],
});
const original: Record<string, any> = {
  ...JSON.parse(fs.readFileSync(config, 'utf8')),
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
  const first = success(await workspaceReport('build', config));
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
    success(await workspaceReport('build', config)).bundleHash,
    first.bundleHash,
    'OGG serial and ZIP timestamps must be deterministic',
  );
  const cold = path.join(temp, 'cold');
  fs.cpSync(project, cold, { recursive: true, filter: (p) => !p.split(path.sep).includes('dist') });
  assert.equal(
    success(await workspaceReport('build', path.join(cold, '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
  );
  success(await workspaceReport('check', path.join(project, 'dist/build')));
  const current = path.join(project, 'dist/build/current.json'),
    pointer = fs.readFileSync(current);
  assert.equal(
    success(await workspaceReport('build', config, { ...process.env, PATH: '' })).bundleHash,
    first.bundleHash,
    'Built-in WASM Vorbis must succeed deterministically without external PATH tools',
  );
  assert.deepEqual(fs.readFileSync(current), pointer);
  const invalid = structuredClone(original);
  invalid.packs[0].sounds[0].variants = [{ id: 'missing', weight: 1 }];
  write(invalid);
  assert.equal((await workspaceReport('check', config)).ok, false);
  assert.equal((await workspaceReport('build', config)).ok, false);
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
  assert.equal(
    (await workspaceReport('check', config)).ok,
    false,
    'pack sound channel layout is required',
  );
  selected.packs[0].sounds[0].channels = 'surround';
  write(selected);
  assert.equal(
    (await workspaceReport('check', config)).ok,
    false,
    'unknown pack sound channel layout must fail',
  );
  selected.packs[0].sounds[0].channels = 'stereo';
  write(selected);
  const second = success(await workspaceReport('build', config)).exports.find(
    (e: { id: string }) => e.id === 'game_pack',
  );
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
  const engine = success(await workspaceReport('build', config)).exports.find(
    (e: { id: string }) => e.id === 'engine',
  );
  const manifest = JSON.parse(
    String(fs.readFileSync(path.join(engine.directory, 'game-assets/manifest.json'))),
  );
  assert.equal(manifest.assets[0].codec, 'ogg');
  assert.equal(manifest.assets[0].variants.length, 2);
  for (const v of manifest.assets[0].variants)
    assert.equal(
      fs.readFileSync(path.join(engine.directory, 'game-assets', v.file)).toString('ascii', 0, 4),
      'OggS',
    );
  success(await workspaceReport('check', path.join(project, 'dist/build')));
  // Gapless OGG loop comments and Vorbis decode parity.
  const loopDir = path.join(temp, 'ogg-loop');
  fs.mkdirSync(loopDir, { recursive: true });
  const loopSound = path.join(loopDir, 'wind_tunnel.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/sounds/wind_tunnel.ashfox'), loopSound);
  const loopCfg = path.join(loopDir, '.ashfoxworkspace');
  fs.writeFileSync(
    loopCfg,
    JSON.stringify({
      ...readSnapshot(loopSound).config,
      packs: [
        {
          name: 'game',
          format: 'game_assets',
          directory: 'dist/game',
          archive: false,
          audio: 'ogg',
          unitsPerMeter: 16,
          pixelsPerUnit: 16,
          spriteFilter: 'nearest',
          assets: [{ id: 'sfx.fire', source: 'wind_tunnel', path: 'sounds/fire' }],
        },
      ],
    }),
  );
  const loopBuilt = success(await workspaceReport('build', loopCfg));
  const loopManifest = readGameAssetManifest(
    JSON.parse(
      fs.readFileSync(
        path.join(loopBuilt.bundlePath, 'assets/game/game-assets/manifest.json'),
        'utf8',
      ),
    ),
  );
  const loopEntry = loopManifest.assets[0];
  assert.ok(loopEntry && loopEntry.kind === 'sound' && loopEntry.codec === 'ogg');
  for (const v of loopEntry.variants) {
    assert.equal(v.sampleRate, 48000);
    assert.equal(v.playback.kind, 'loop');
    assert.equal(v.playback.kind === 'loop' ? v.playback.startFrame : -1, 0);
    assert.equal(v.playback.kind === 'loop' ? v.playback.endFrame : -1, 174720);
    const oggBytes = fs.readFileSync(
      path.join(loopBuilt.bundlePath, 'assets/game/game-assets', v.file),
    );
    const comments = readVorbisComments(oggBytes);
    assert.equal(comments.LOOPSTART, '0');
    assert.equal(comments.LOOPLENGTH, '174720');
    const decoded = await decodeVorbis(oggBytes);
    assert.equal(decoded.channels, v.channels);
    assert.ok(decoded.samples.length > 0);
  }
  console.log(
    'audio packs: real WASM Vorbis decode, gapless loop comments, exact references, cold reproducibility, variant settings, empty PATH build and abort handling ok',
  );
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
