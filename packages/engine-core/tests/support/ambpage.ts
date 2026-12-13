import fs from 'node:fs';
import path from 'node:path';
import { buildSync } from 'esbuild';
import {
  ambienceReverbAssetId,
  compileAmbienceSoundAssets,
  projectAmbienceLayerWire,
} from '../../src/compiler/world/ambienceAssets';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { STD_LOOK_LIBRARY } from './look';
import type { WorldAmbienceWire } from '../../../../packages/library/sdk/spec/ambience';

export function renderFixture() {
  const files = new Map(
    [...STD_LOOK_LIBRARY].map(([spec, source]) => {
      const path = virtualLibraryLogicalPath(spec);
      return [path, { path, source }] as const;
    }),
  );
  const { ambience } = resolveWorldAmbience('render.ashfox', (p) => files.get(p)?.source);
  const presets: WorldAmbienceWire['presets'] = Object.fromEntries(
    (['river_flow', 'plaza_crowd', 'wind_open', 'tavern_murmur'] as const).map((id) => [
      id,
      { layers: ambience.presets[id].layers.map(projectAmbienceLayerWire) },
    ]),
  );
  const wire = renderWire(presets);
  const assets = compileAmbienceSoundAssets(wire, ambience, files).map(({ id, sounds }) => {
    const sound = sounds[0];
    const file = 'data:audio/wav;base64,' + Buffer.from(sound.wav).toString('base64');
    return { id, variants: [{ file, sampleRate: sound.sample_rate, playback: sound.playback }] };
  });
  return { wire, assets };
}

export function writeAmbiencePage(file: string) {
  const script = buildSync({
    entryPoints: [path.join(__dirname, 'ambrender.js')],
    bundle: true,
    write: false,
    platform: 'browser',
  }).outputFiles[0].text;
  fs.writeFileSync(
    file,
    '<!doctype html><meta charset="utf-8"><pre>Rendering…</pre><script>window.ambienceFixture=' +
      JSON.stringify(renderFixture()) +
      ';</script><script>' +
      script +
      '</script>',
  );
}

function renderWire(presets: WorldAmbienceWire['presets']): WorldAmbienceWire {
  const outdoors = { gainScale: 1, stageMask: 15, enclosure: -1 };
  return {
    presets,
    emitters: [
      {
        ...outdoors,
        seed: 'a',
        preset: 'river_flow',
        shape: 'polyline',
        points: [
          [0, 0, -20],
          [0, 0, 20],
        ],
      },
      { ...outdoors, seed: 'b', preset: 'plaza_crowd', shape: 'point', position: [39, 0, -4] },
      {
        ...outdoors,
        seed: 'c',
        preset: 'tavern_murmur',
        enclosure: 0,
        shape: 'box',
        min: [50, -2, -5],
        max: [60, 5, 5],
      },
    ],
    beds: [
      {
        region: 'exterior',
        seed: 'd',
        preset: 'wind_open',
        gainScale: 1,
        stageMask: 15,
        min: [-100, -5, -100],
        max: [50, 10, 100],
        clipPlanes: [],
      },
    ],
    enclosures: [
      {
        id: 'room',
        min: [50, -2, -5],
        max: [60, 5, 5],
        openness: 0,
        adjacent: [],
        space: 'timber_room',
      },
    ],
    reverb: { timber_room: ambienceReverbAssetId('timber_room') },
  };
}
