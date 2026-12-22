import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { type compileNodeBundle, narrowSnapshotToEntries, readSnapshot } from '@ashfox/asset-build';
import { readWorldManifest } from '@ashfox/engine-core';
import {
  worldModelBindings,
  worldModelFiles,
  worldNpcFile,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8, isClosedContractRecord } from '@ashfox/internal-contracts';

const fixtureRoot = path.resolve(__dirname, './fixtures/harbor');

export const copyFixture = (dst: string, mutate?: (dir: string) => void): string => {
  fs.cpSync(fixtureRoot, dst, { recursive: true });
  mutate?.(dst);
  const cfgPath = path.join(dst, '.ashfoxworkspace');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { entry: { packageName: string } }[];
    settings?: AshfoxSettingsOverride;
  };
  cfg.exports = cfg.exports.filter((e) => e.entry.packageName === 'worlds');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return cfgPath;
};

export const replaceText = (file: string, from: string, to: string): void => {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `expected ${from} in ${file}`);
  fs.writeFileSync(file, text.replace(from, to));
};

export const inspectWorldNpcs = (bundle: Awaited<ReturnType<typeof compileNodeBundle>>) => {
  const manifestBytes = bundle.artifacts.find((a) => a.path.endsWith('.world.json'))!.bytes;
  const manifest = readWorldManifest(JSON.parse(decodeUtf8(manifestBytes)));
  const state = 'worldState' in manifest ? manifest.worldState : undefined;
  const bindings =
    isClosedContractRecord(state) && isClosedContractRecord(state.life)
      ? worldModelBindings(state.life)
      : [];
  const expected = bindings
    .flatMap((m) =>
      worldModelFiles(m).map((kind) => `assets/beacon_cove/${worldNpcFile(m.id, kind)}`),
    )
    .sort();
  const actual = bundle.artifacts
    .filter((a) => a.path.includes('/npcs/'))
    .map((a) => a.path)
    .sort();
  assert.deepEqual(actual, expected);
  return { bindings, actual };
};

export const shrinkBeaconTerrain = (root: string, dropSettlement = false): void => {
  const file = path.join(root, 'assets/worlds/beacon_cove.ashfox');
  replaceText(file, '  trees { query = { all = [tree, halophyte]; }; }\n', '');
  replaceText(
    file,
    'seed = 71; size = 128u; chunk_size = 64u;',
    'seed = 71; size = 64u; chunk_size = 64u; chunk_quads = 4;',
  );
  replaceText(
    file,
    'scatter needles { asset = wild_tree; biome = any; density = 0.14; min_spacing = 10; avoid = [settlements, roads]; }',
    '',
  );
  if (!dropSettlement) {
    replaceText(
      file,
      'buildings { beacon_hall as alpha; beacon_hall as gamma; }',
      'buildings { beacon_hall as alpha; }',
    );
    return;
  }
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    text
      .replace(/  settlement station \{[\s\S]*?  \}\n/, '')
      .replace(/  import "\.\.\/structures\/beacon_hall\.ashfox" as beacon_hall;\n/, '')
      .replace(/  import "\.\.\/models\/[^\n]*\n/g, '')
      .replace(
        'import "../module/port/colony.ashfox" as colony;',
        'import "../module/port/basin.ashfox" as basin;',
      ),
  );
};

export const trimToVehicle = (root: string): void => {
  shrinkBeaconTerrain(root);
  replaceText(path.join(root, 'assets/module/port/colony.ashfox'), 'flock = gull_drone;\n', '');
  replaceText(
    path.join(root, 'assets/module/port/colony.ashfox'),
    'population = [deck_pilot, deck_medic]; vehicles = [skiff_cart];',
    'vehicles = [skiff_cart];',
  );
  for (const imp of ['harbor_pilot', 'harbor_medic', 'gull_drone']) {
    replaceText(
      path.join(root, 'assets/worlds/beacon_cove.ashfox'),
      `import "../models/${imp}.ashfox" as ${imp};\n`,
      '',
    );
  }
};

export const readWorldOnlySnapshot = (cfgPath: string) => {
  const full = readSnapshot(cfgPath);
  const narrowed = narrowSnapshotToEntries(full, ['assets/worlds/beacon_cove.ashfox']);
  const exports = full.config.exports.filter((e) => e.entry.packageName === 'worlds');
  const configuration = JSON.stringify({ ...narrowed.config, exports });
  return { ...narrowed, configuration, config: { ...narrowed.config, exports } };
};
