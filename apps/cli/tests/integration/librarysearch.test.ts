'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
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

const withoutNs = searchJson(['search', 'PortcullisGate', '--limit', '5']);
assert.equal(withoutNs.result!.namespace, null);
assert.equal(withoutNs.result!.matches[0]?.module, 'structure/dungeon/trap_gate');
assert.ok(withoutNs.result!.matches[0]!.matchedExports.includes('PortcullisGate'));

for (const foliageExport of ['OakTree', 'BirchTree', 'PineTree', 'Bush', 'Hedge']) {
  const folRes = searchJson(['search', foliageExport, '--limit', '3']);
  assert.equal(folRes.result!.matches[0]?.module, 'model/nature/foliage');
  assert.ok(folRes.result!.matches[0]!.matchedExports.includes(foliageExport));
}

const textOut = runCli(['library', 'std', 'search', 'bell_chime', '--limit', '2']);
assert.equal(textOut.status, 0, textOut.stderr);
assert.match(textOut.stdout, /sound\/ui\/chime/);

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
  // Unsupported flags must be rejected even when their explicit value equals the default.
  ['library', 'list', '--to', 'assets/module'],
  ['library', 'list', '--to', 'custom/out'],
  ['library', 'std', 'list', '--to', 'assets/module'],
  ['library', 'std', 'list', '--to', 'custom/out'],
  ['library', 'std', 'show', 'model/rig/biped', '--to', 'assets/module'],
  ['library', 'std', 'catalog', '--to', 'assets/module'],
  ['library', 'search', 'biped', '--to', 'assets/module'],
  ['library', 'std', 'search', 'biped', '--to', 'assets/module'],
  ['library', 'list', '--workspace', 'showcase/.ashfoxworkspace'],
  ['library', 'std', 'eject', 'model/rig/biped', '--workspace', 'showcase/.ashfoxworkspace'],
  ['library', 'std', 'catalog', '--domain', 'model'],
]) {
  const bad = runCli(badArgs);
  assert.equal(bad.status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${bad.status}`);
}

// Repeated singleton flags must fail instead of silently overwriting earlier input.
for (const [args, expectedFlag] of [
  [['library', 'std', 'eject', 'model/rig/biped', '--to', 'dir-a', '--to', 'dir-b'], '--to'],
  [
    [
      'library',
      'std',
      'eject',
      'model/rig/biped',
      '--to',
      'assets/module',
      '--to',
      'assets/module',
    ],
    '--to',
  ],
  [['library', 'std', 'list', '--json', '--json'], '--json'],
  [['library', 'std', 'eject', 'model/rig/biped', '--force', '--force'], '--force'],
] as const) {
  const dup = runCli([...args]);
  assert.equal(dup.status, 2, `Expected exit 2 for ${args.join(' ')}, got ${dup.status}`);
  assert.match(
    dup.stdout + dup.stderr,
    new RegExp(`Duplicate ${expectedFlag}`),
    `Expected Duplicate ${expectedFlag} error for ${args.join(' ')}, got: ${dup.stdout}${dup.stderr}`,
  );
}

// Catalog accepts repeatable --workspace flags and help surfaces every accepted library option.
const repeatCatalog = runCli([
  'library',
  'std',
  'catalog',
  '--workspace',
  'showcase/.ashfoxworkspace',
  '--workspace',
  'showcase/.ashfoxworkspace',
  '--json',
]);
assert.equal(repeatCatalog.status, 0, repeatCatalog.stderr);

for (const helpArgs of [
  ['library', '--help'],
  ['help', 'library'],
]) {
  const help = runCli(helpArgs);
  assert.equal(help.status, 0, `${helpArgs.join(' ')}: ${help.stderr}`);
  for (const expectedOpt of [
    '--json',
    '--domain <d>',
    '--kind <k>',
    '--limit <n>',
    '--workspace <path>',
    '--to <dir>',
    '--force',
  ]) {
    assert.ok(
      help.stdout.includes(expectedOpt),
      `Expected "${helpArgs.join(' ')}" output to include "${expectedOpt}", got:\n${help.stdout}`,
    );
  }
}

// 2. Assert 100% of all library/std/ modules are retrievable via targeted search queries.
// Every `.ashfox` source under library/std is exactly one canonical stdlib module.
const stdSourceCount = fs
  .readdirSync(path.join(root, 'library/std'), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ashfox')).length;
assert.ok(stdSourceCount > 0, 'Expected stdlib sources under library/std');
const bundled = loadBundledStdLibrary();
const descriptors = listVirtualLibraries(bundled);
assert.equal(
  descriptors.length,
  stdSourceCount,
  `Expected ${stdSourceCount} std modules, found ${descriptors.length}`,
);
assert.ok(
  descriptors.some((d) => d.specifier === 'std/sprite/tile/flora'),
  'Expected std/sprite/tile/flora among bundled std modules',
);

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
  ['quadruped feline anatomy body', ['model/anatomy/feline_body']],
  ['cozy chibi character rig', ['model/rig/biped']],
  ['RPG NPC quest merchant', ['core/hook/npc']],
  ['loot chest drop sparkle', ['core/hook/loot', 'vfx/rpg/drop_sparkle', 'model/prop/container']],
  ['RPG level up celebration', ['vfx/rpg/level_up', 'sound/rpg/level_up']],
  [
    'melee sword slash',
    ['vfx/melee/slash', 'model/motion/humanoid/onehand_melee', 'sound/combat/blade'],
  ],
  ['knight armor shield', ['model/armor/shield', 'model/armor/helm', 'model/armor/cuirass']],
  [
    'magic staff cast spell',
    ['model/weapon/staff', 'model/motion/humanoid/staff', 'sound/rpg/magic_cast'],
  ],
  ['cobblestone stone tile', ['sprite/tile/stone']],
  ['earth dirt grass tile', ['sprite/tile/earth']],
  ['wood plank tile', ['sprite/tile/wood']],
  ['damage font crit number', ['sprite/ui/damage_font']],
  ['forged iron metal material', ['core/material/metal']],
  ['medieval castle stone palette', ['core/palette/medieval']],
  ['archery bow draw release', ['model/motion/archery', 'model/weapon/bow']],
  ['world theme art bible', ['core/theme/medieval_kingdom']],
  ['equine horse quadruped anatomy body', ['model/anatomy/equine_body']],
  ['dungeon portcullis gate trap', ['structure/dungeon/trap_gate']],
  ['stone archway gothic door portal', ['structure/arch/medieval']],
  ['footstep stone cobble walk foley', ['sound/foley/footstep']],
  ['lightning bolt volt arc', ['vfx/element/lightning']],
  ['boulder cliff ore rock formation', ['model/nature/rock']],
  ['campfire foliage grass berry bush', ['model/nature/foliage']],
  ['oak tree pine birch foliage', ['model/nature/foliage']],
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
  `librarysearch: ${descriptors.length}/${descriptors.length} stdlib modules + ${AGENT_PROMPTS.length}/${AGENT_PROMPTS.length} multi-genre prompts passed\n`,
);
