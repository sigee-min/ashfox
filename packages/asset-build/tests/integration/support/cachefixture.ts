import { readSnapshot } from '@ashfox/asset-build';
import { BEDROCK_ACTOR_SOURCE } from './actor';
import {
  exportSpec,
  gamePackSpec,
  pkgSpec,
  showcaseSource,
  workspaceConfig,
  writeWorkspace,
} from './workspace';

const fixtureSource = (group: string, name: string): string => {
  if (name === 'bedrock_actor') {
    return BEDROCK_ACTOR_SOURCE.replace(
      'model bedrock_actor {',
      'model bedrock_actor {\n  import "shared/tints" as local;',
    ).replace('#141820', 'local.CacheTint.tint');
  }
  if (name === 'mist_sky') {
    return `ashfox 1
world mist_sky {
  terrain { size = 64u; chunk_size = 64u; chunk_quads = 16; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region peak { landform = continent; at = (0, 0); radius = 96; elevation = 48; blend = 0; climate = temperate; }
}`;
  }
  return showcaseSource(`${group}/${name}.ashfox`).replace(
    /  (?:import .* as quay;|place quay\.QuayBeacon .*})\n/g,
    '',
  );
};

export const fixture = (directory: string, mode: 'build' | 'check') => {
  const groups = [
    { name: 'models', names: ['tideline_heron', 'bedrock_actor'], format: 'glb' },
    { name: 'sprites', names: ['stitched_panel', 'seed_pouch'], format: 'png' },
    { name: 'sounds', names: ['leaf_steps'], format: 'wav' },
    { name: 'structures', names: ['kiln_hall'], format: 'glb' },
    { name: 'vfx', names: ['firefly_spiral'], format: 'glb' },
    { name: 'worlds', names: ['mist_sky'], format: 'glb' },
  ].filter((g) => mode === 'build' || g.name === 'models' || g.name === 'sounds');

  const files: Record<string, string> = {
    'assets/module/shared/tints.ashfox':
      'ashfox 1\nmodule tints { export design CacheTint { tint: color = #755033; } }\n',
  };
  for (const g of groups) {
    for (const name of g.names)
      files[`assets/${g.name}/${name}.ashfox`] = fixtureSource(g.name, name);
  }
  // Leave one entry without a delivery target to exercise the build-check cache.
  const exports = groups.flatMap((g) =>
    g.names
      .filter((name) => name !== 'seed_pouch')
      .map((name) => exportSpec(name, g.name, name, g.format)),
  );
  const packages = [
    ...groups.map((g) =>
      pkgSpec(g.name, `assets/${g.name}`, g.names, [], g.name === 'models' ? ['shared'] : []),
    ),
    pkgSpec('shared', 'assets/module/shared', [], [{ subpath: './tints', path: 'tints.ashfox' }]),
  ];
  const packs = [
    gamePackSpec(
      'game',
      exports
        .filter((e) => ['models', 'sprites', 'sounds'].includes(e.entry.packageName))
        .map((e) => ({ id: e.name, source: e.name, path: `assets/${e.name}` })),
      { archive: true, audio: 'ogg' },
    ),
  ];
  return readSnapshot(
    writeWorkspace(
      directory,
      workspaceConfig('cache_metadata', packages, { exports, packs }),
      files,
    ),
  );
};
