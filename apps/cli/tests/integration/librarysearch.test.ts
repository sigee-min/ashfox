'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { loadBundledStdLibrary } from '@ashfox/asset-build';
import { listVirtualLibraries, searchVirtualLibraries } from '@ashfox/engine-core';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

const runCli = (args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
  });

interface SearchEnvelope {
  readonly format: string;
  readonly version: number;
  readonly command: string;
  readonly ok: boolean;
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  readonly result: {
    readonly namespace: string | null;
    readonly query: string;
    readonly domain: string | null;
    readonly kind: string | null;
    readonly limit: number;
    readonly totalMatches: number;
    readonly matches: readonly {
      readonly module: string;
      readonly specifier: string;
      readonly namespace: string;
      readonly domain: string;
      readonly score: number;
      readonly exports: readonly string[];
      readonly matchedExports: readonly string[];
      readonly matchedKeywords: readonly string[];
    }[];
  } | null;
}

const searchJson = (args: string[]): SearchEnvelope => {
  const res = runCli(['library', ...args, '--json']);
  assert.equal(res.status, 0, `CLI failed (${args.join(' ')}): ${res.stdout}${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as SearchEnvelope;
  assert.equal(parsed.format, 'ashfox-cli-result');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.command, 'library');
  assert.equal(parsed.ok, true);
  assert.ok(parsed.result !== null);
  return parsed;
};

// 1. CLI search contract: with [ns] and without [ns], text output, filters, and error cases.
const withNs = searchJson([
  'std',
  'search',
  'biped',
  '--domain',
  'model',
  '--kind',
  'rig',
  '--limit',
  '3',
]);
assert.equal(withNs.result!.namespace, 'std');
assert.equal(withNs.result!.domain, 'model');
assert.equal(withNs.result!.kind, 'rig');
assert.equal(withNs.result!.limit, 3);
assert.equal(withNs.result!.matches[0]?.module, 'model/rig/biped');

const withoutNs = searchJson(['search', 'TavernBar', '--limit', '5']);
assert.equal(withoutNs.result!.namespace, null);
assert.equal(withoutNs.result!.matches[0]?.module, 'structure/interior/tavern');
assert.ok(withoutNs.result!.matches[0]!.matchedExports.includes('TavernBar'));

const textOut = runCli(['library', 'std', 'search', 'saferoom_bolt_slam', '--limit', '2']);
assert.equal(textOut.status, 0, textOut.stderr);
assert.match(textOut.stdout, /sound\/horror\/stinger/);

const zeroTextOut = runCli(['library', 'search', 'zzzz_nonexistent_xyzzy']);
assert.equal(zeroTextOut.status, 0, zeroTextOut.stderr);
assert.match(zeroTextOut.stdout, /No modules matched/);

// Error handling: invalid arguments, unknown namespace, invalid limit, duplicate/misplaced flags.
for (const badArgs of [
  ['library', 'search'],
  ['library', 'std', 'search'],
  ['library', 'stdd', 'search', 'biped', '--json'],
  ['library', 'std', 'search', 'biped', '--limit', '0', '--json'],
  ['library', 'std', 'search', 'biped', '--limit', 'abc', '--json'],
  ['library', 'std', 'search', 'biped', '--domain', 'model', '--domain', 'vfx', '--json'],
  ['library', 'std', 'search', 'biped', '--kind', 'rig', '--kind', 'hook', '--json'],
  ['library', 'std', 'search', 'biped', '--limit', '3', '--limit', '5', '--json'],
  ['library', 'std', 'search', 'biped', '--domain'],
  ['library', 'std', 'list', '--domain', 'model'],
  ['library', 'std', 'search', 'biped', '--force'],
]) {
  const bad = runCli(badArgs);
  assert.equal(bad.status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${bad.status}`);
}

// 2. Assert 100% of all 214 library/std/ modules are retrievable via targeted search queries.
const bundled = loadBundledStdLibrary();
const descriptors = listVirtualLibraries(bundled);
assert.equal(descriptors.length, 214, `Expected 214 std modules, found ${descriptors.length}`);

for (const desc of descriptors) {
  const byId = searchVirtualLibraries(bundled, desc.id, { limit: 3 });
  assert.equal(
    byId[0]?.specifier,
    desc.specifier,
    `Expected #1 hit for "${desc.id}" to be ${desc.specifier}, got ${byId[0]?.specifier}`,
  );
  const byWords = searchVirtualLibraries(bundled, desc.id.replace(/[/_]/gu, ' '), { limit: 3 });
  assert.ok(
    byWords.some((m) => m.specifier === desc.specifier),
    `Expected top-3 recall for "${desc.id.replace(/[/_]/gu, ' ')}" to include ${desc.specifier}`,
  );
}

// 3. Assert >= 24 multi-genre IP-neutral agent discovery prompts achieve top-3 recall. The CLI
// contract is covered above; recall runs in-process through the same search the CLI calls.
const AGENT_PROMPTS: readonly (readonly [string, readonly string[]])[] = [
  ['cozy RPG potion', ['sprite/item/potion']],
  ['cozy tavern interior hearth', ['structure/interior/tavern']],
  ['cozy chibi character rig', ['model/rig/biped']],
  ['storybook pastel town palette', ['core/palette/pastel', 'structure/arch/storybook']],
  ['RPG NPC quest merchant', ['core/hook/npc']],
  ['loot chest drop sparkle', ['core/hook/loot', 'vfx/rpg/drop_sparkle', 'model/prop/container']],
  ['RPG level up celebration', ['vfx/rpg/level_up', 'sound/rpg/level_up']],
  [
    'co-op zombie FPS',
    ['core/hook/coop', 'model/motion/humanoid/zombie', 'model/rig/fps_arms', 'sprite/ui/coop_hud'],
  ],
  ['zombie shamble locomotion', ['model/motion/humanoid/zombie']],
  ['zombie horde director saferoom', ['core/hook/director', 'structure/interior/saferoom']],
  ['first person arms weapon mount', ['model/rig/fps_arms']],
  [
    'shotgun muzzle flash blast',
    ['vfx/weapon/muzzle_flash', 'vfx/weapon/shotgun_blast', 'sound/weapon/shotgun'],
  ],
  ['medkit revive healing coop', ['core/hook/coop', 'sound/foley/medical', 'model/prop/medical']],
  ['horror spawn stinger alarm', ['sound/horror/stinger', 'sound/ambient/urban_alarm']],
  ['sci-fi cryo pod console', ['structure/interior/scifi']],
  ['sci-fi bulkhead architecture', ['structure/arch/scifi']],
  ['plasma bolt energy weapon', ['vfx/weapon/plasma_bolt', 'sound/weapon/energy']],
  ['mech servo walk', ['model/rig/mech', 'model/motion/mech', 'sound/mech/servo']],
  ['energy shield hex break', ['vfx/shield/hex_ripple', 'vfx/shield/shield_break']],
  [
    'melee sword slash',
    ['vfx/melee/slash', 'model/motion/humanoid/onehand_melee', 'sound/combat/blade'],
  ],
  ['knight armor shield', ['model/armor/shield', 'model/armor/helm', 'model/armor/cuirass']],
  [
    'magic staff cast spell',
    ['model/weapon/staff', 'model/motion/humanoid/staff', 'sound/rpg/magic_cast'],
  ],
  ['rain weather storm', ['vfx/weather/rain_sheet', 'sound/weather/storm']],
  ['cobblestone stone tile', ['sprite/tile/stone']],
  ['earth dirt grass tile', ['sprite/tile/earth']],
  ['wood plank tile', ['sprite/tile/wood']],
  ['damage font crit number', ['sprite/ui/damage_font']],
  ['crosshair reticle UI', ['sprite/ui/crosshair']],
  ['forged iron metal material', ['core/material/metal']],
  ['medieval castle stone palette', ['core/palette/medieval']],
  ['traversal jump pad portal hook', ['core/hook/traversal']],
  ['archery bow draw release', ['model/motion/archery', 'model/weapon/bow']],
  [
    'world theme art bible',
    ['core/theme/medieval_kingdom', 'core/theme/frost_citadel', 'core/theme/neon_outpost'],
  ],
];
assert.ok(AGENT_PROMPTS.length >= 24);

for (const [prompt, expectedIds] of AGENT_PROMPTS) {
  const top3 = searchVirtualLibraries(bundled, prompt, { limit: 3 }).map((m) => m.id);
  assert.ok(
    expectedIds.some((id) => top3.includes(id)),
    `Prompt "${prompt}" missed top-3 recall; expected one of [${expectedIds.join(', ')}], got [${top3.join(', ')}]`,
  );
}

process.stdout.write(
  `librarysearch: 214/214 stdlib modules + ${AGENT_PROMPTS.length}/${AGENT_PROMPTS.length} multi-genre prompts passed\n`,
);
