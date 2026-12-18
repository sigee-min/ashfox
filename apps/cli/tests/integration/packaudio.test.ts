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
  createVorbisEncoder,
  decodeVorbis,
  readGameAssetManifest,
  readSnapshot,
  readVorbisComments,
} from '@ashfox/asset-build';
import { encodeWav } from '@ashfox/audio-core';
import { unzipSync } from 'fflate';

const root = REPO_ROOT;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-packaudio-'));
const project = path.join(temp, 'project');
const config = writeWorkspace(project, {
  name: 'packaudio-test',
  packages: [
    pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
    pkgSpec({ name: 'sounds', root: 'assets/sounds', entries: ['leaf_steps'] }),
  ],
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

const main = async () => {
  // 1. Minecraft Java mono OGG pack + archive + Vorbis decode verification.
  const built = success(await workspaceReport('build', config));
  const packOut = built.exports.find((e: { id: string }) => e.id === 'game_pack');
  const soundsJson = JSON.parse(
    fs.readFileSync(path.join(packOut.directory, 'resource-pack/assets/demo/sounds.json'), 'utf8'),
  );
  const event = soundsJson['combat.leaf_steps'];
  assert.ok(event && event.sounds.length >= 2);
  const variant = event.sounds[0].name.split('/').at(-1);
  const monoOgg = fs.readFileSync(
    path.join(
      packOut.directory,
      `resource-pack/assets/demo/sounds/combat.leaf_steps/${variant}.ogg`,
    ),
  );
  assert.equal((await decodeVorbis(monoOgg)).channels, 1);
  const archiveFiles = unzipSync(fs.readFileSync(path.join(packOut.directory, 'game_pack.zip')));
  assert.ok(archiveFiles[`assets/demo/sounds/combat.leaf_steps/${variant}.ogg`]);

  // 2. Vorbis encoder abort handling fails closed.
  const controller = new AbortController();
  const encoder = await createVorbisEncoder(controller.signal);
  setImmediate(() => controller.abort());
  await assert.rejects(
    () => encoder.encode(encodeWav(new Float64Array(48000 * 2), 48000, 1)),
    /Encoding cancelled/,
  );

  // 3. Channel layout validation + explicit stereo + game_assets OGG manifest.
  const selected = structuredClone(original);
  selected.packs[0].sounds[0].channels = 'surround';
  fs.writeFileSync(config, JSON.stringify(selected));
  assert.equal((await workspaceReport('check', config)).ok, false);
  selected.packs[0].sounds[0].channels = 'stereo';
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
  fs.writeFileSync(config, JSON.stringify(selected));
  const second = success(await workspaceReport('build', config));
  const packOut2 = second.exports.find((e: { id: string }) => e.id === 'game_pack');
  const stereoOgg = fs.readFileSync(
    path.join(
      packOut2.directory,
      `resource-pack/assets/demo/sounds/combat.leaf_steps/${variant}.ogg`,
    ),
  );
  assert.equal((await decodeVorbis(stereoOgg)).channels, 2);
  const engineOut = second.exports.find((e: { id: string }) => e.id === 'engine');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(engineOut.directory, 'game-assets/manifest.json'), 'utf8'),
  );
  assert.equal(manifest.assets[0].codec, 'ogg');
  assert.equal(
    fs
      .readFileSync(
        path.join(engineOut.directory, 'game-assets', manifest.assets[0].variants[0].file),
      )
      .toString('ascii', 0, 4),
    'OggS',
  );

  // 4. Gapless OGG loop comments & Vorbis decode parity.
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
  const loopEntry = readGameAssetManifest(
    JSON.parse(
      fs.readFileSync(
        path.join(loopBuilt.bundlePath, 'assets/game/game-assets/manifest.json'),
        'utf8',
      ),
    ),
  ).assets[0];
  assert.ok(loopEntry && loopEntry.kind === 'sound' && loopEntry.codec === 'ogg');
  for (const v of loopEntry.variants) {
    assert.equal(v.playback.kind, 'loop');
    const oggBytes = fs.readFileSync(
      path.join(loopBuilt.bundlePath, 'assets/game/game-assets', v.file),
    );
    const comments = readVorbisComments(oggBytes);
    assert.equal(comments.LOOPSTART, '0');
    assert.equal(comments.LOOPLENGTH, '174720');
    assert.equal((await decodeVorbis(oggBytes)).channels, v.channels);
  }
  console.log(
    'audio packs: WASM Vorbis decode, gapless loop comments, channel layouts and abort handling ok',
  );
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
