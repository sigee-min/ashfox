'use strict';
import { commandOutput, REPO_ROOT } from './support/observecheck';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadBundledStdLibrary } from '@ashfox/asset-build';
import {
  describeVirtualModule,
  listVirtualLibraries,
  searchVirtualLibraries,
} from '@ashfox/engine-core';

const root = REPO_ROOT;

interface LibraryEnvelope<Result> {
  readonly format: string;
  readonly version: number;
  readonly command: string;
  readonly ok: boolean;
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  readonly result: Result | null;
}

interface SearchResult {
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
}

const libraryJson = async <Result>(args: string[]): Promise<LibraryEnvelope<Result>> => {
  const res = await commandOutput(['library', ...args, '--json'], { cwd: root, timeout: 60000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout) as LibraryEnvelope<Result>;
  assert.equal(parsed.format, 'ashfox-cli-result');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.command, 'library');
  assert.equal(parsed.ok, true);
  assert.ok(parsed.result !== null);
  return parsed;
};

const searchJson = async (args: string[]) => await libraryJson<SearchResult>(args);

void (async () => {
  // 1. CLI search contract: with [ns] and without [ns], text output, and filters.
  const withNs = await libraryJson<SearchResult>([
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

  const withoutNs = await libraryJson<SearchResult>(['search', 'PortcullisGate', '--limit', '5']);
  assert.equal(withoutNs.result!.namespace, null);
  assert.equal(withoutNs.result!.matches[0]?.module, 'structure/dungeon/trap_gate');
  assert.ok(withoutNs.result!.matches[0]!.matchedExports.includes('PortcullisGate'));

  for (const foliageExport of [
    'GrassTuft',
    'FernCluster',
    'Reeds',
    'FallenLog',
    'Bush',
    'BerryBush',
    'Hedge',
  ]) {
    const folRes = await searchJson(['search', foliageExport, '--limit', '3']);
    assert.equal(folRes.result!.matches[0]?.module, 'model/nature/foliage');
    assert.ok(folRes.result!.matches[0]!.matchedExports.includes(foliageExport));
  }

  const textOut = await commandOutput(['library', 'std', 'search', 'bell_chime', '--limit', '2'], {
    cwd: root,
    timeout: 60000,
  });
  assert.equal(textOut.status, 0, textOut.stderr);
  assert.match(textOut.stdout, /sound\/ui\/chime/);

  const zeroTextOut = await commandOutput(['library', 'search', 'zzzz_nonexistent_xyzzy'], {
    cwd: root,
    timeout: 60000,
  });
  assert.equal(zeroTextOut.status, 0, zeroTextOut.stderr);
  assert.match(zeroTextOut.stdout, /No modules matched/);

  // 2. Assert 100% of all library/std/ modules are retrievable via targeted search queries.
  // Every `.ashfox` source under packages/library/std is exactly one canonical stdlib module.
  const stdSourceCount = fs
    .readdirSync(path.join(root, 'packages/library/std'), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ashfox')).length;
  assert.ok(stdSourceCount > 0, 'Expected stdlib sources under packages/library/std');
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

  // The site consumes the catalog's detailed exports/params, imports, paths and source.
  // Compare the complete released records against the engine description, including key order.
  const assertProjection = (actual: object, expected: object): void => {
    assert.deepEqual(actual, expected);
    assert.deepEqual(Object.keys(actual), Object.keys(expected));
  };

  type ModuleRecord = { readonly specifier: string };

  const testModuleProjection = async (
    id: string,
    listed: readonly ModuleRecord[],
    catalog: readonly ModuleRecord[],
  ): Promise<void> => {
    const specifier = `std/${id}`;
    const desc = describeVirtualModule(specifier, bundled.get(specifier)!);
    const summary = {
      module: id,
      specifier,
      domain: desc.domain,
      category: desc.category,
      unitId: desc.unitId,
      exports: desc.exports.map((item) => item.name),
      params: desc.params.map((item) => item.name),
    };
    const detail = {
      ...summary,
      logicalPath: desc.logicalPath,
      imports: desc.imports,
      detailedExports: desc.exports,
      detailedParams: desc.params,
    };
    assertProjection(
      listed.find((module) => module.specifier === specifier)!,
      summary,
    );
    assertProjection(
      catalog.find((module) => module.specifier === specifier)!,
      {
        ...detail,
        usedBy: [],
        source: desc.source,
      },
    );
    // Show accepts equivalent module spellings without altering the projected identity.
    const show = (await libraryJson<object>(['std', 'show', `/${id}.ashfox`])).result!;
    assertProjection(show, { namespace: 'std', ...detail, source: desc.source });

    const match = searchVirtualLibraries(bundled, id, { namespace: 'std', limit: 1 })[0]!;
    assert.equal(match.specifier, specifier);
    const search = (await searchJson(['std', 'search', id, '--limit', '1'])).result!.matches;
    assert.equal(search.length, 1);
    assert.deepEqual(
      (await libraryJson<object>(['std', 'show', search[0]!.specifier])).result,
      show,
    );
    assertProjection(search[0]!, {
      module: summary.module,
      specifier,
      namespace: 'std',
      domain: summary.domain,
      category: summary.category,
      unitId: summary.unitId,
      score: match.score,
      exports: summary.exports,
      params: summary.params,
      matchedExports: match.matchedExports,
      matchedKeywords: match.matchedKeywords,
    });
  };

  const testSharedModuleProjections = async (): Promise<void> => {
    const list = (await libraryJson<{ modules: readonly ModuleRecord[] }>(['std', 'list'])).result!;
    const catalog = (await libraryJson<{ modules: readonly ModuleRecord[] }>(['std', 'catalog']))
      .result!;
    assert.deepEqual(
      list.modules.map((module) => module.specifier),
      descriptors.map((desc) => desc.specifier),
    );
    assert.deepEqual(
      catalog.modules.map((module) => module.specifier),
      descriptors.map((desc) => desc.specifier),
    );

    // Nested path with imports and export targets, plus a distinct domain with params.
    for (const id of ['model/motion/humanoid/onehand_melee', 'sound/ui/chime']) {
      await testModuleProjection(id, list.modules, catalog.modules);
    }
  };

  await testSharedModuleProjections();

  const missingModule = 'zzzz_nonexistent_xyzzy';
  assert.deepEqual(
    (await libraryJson<{ modules: readonly object[] }>(['std', 'list', missingModule])).result!
      .modules,
    [],
  );
  assert.deepEqual((await searchJson(['std', 'search', missingModule])).result!.matches, []);
  for (const target of [missingModule, 'other/model/rig/biped', 'std/std/model/rig/biped']) {
    const missingShow = await commandOutput(['library', 'std', 'show', target, '--json'], {
      cwd: root,
      timeout: 60000,
    });
    assert.equal(missingShow.status, 2);
    const missingReport = JSON.parse(missingShow.stdout) as LibraryEnvelope<object>;
    assert.equal(missingReport.ok, false);
    assert.equal(missingReport.result, null);
    assert.equal(missingReport.diagnostics[0]?.code, 'library.unknown-module');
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
    ['fern reeds fallen log hedge foliage', ['model/nature/foliage']],
    [
      'oak spruce pine birch tree species',
      ['world/tree/species', 'structure/block/trees', 'structure/tree/palette'],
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

  // Library CLI option validation, duplicate flags, repeatable --workspace & help options.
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
    ['library', 'list', '--to', 'assets/module'],
    ['library', 'list', '--to', 'custom/out'],
    ['library', 'std', 'list', '--to', 'assets/module'],
    ['library', 'std', 'list', '--to', 'custom/out'],
    ['library', 'std', 'show', 'model/rig/biped', '--to', 'assets/module'],
    ['library', 'std', 'catalog', '--to', 'assets/module'],
    ['library', 'search', 'biped', '--to', 'assets/module'],
    ['library', 'std', 'search', 'biped', '--to', 'assets/module'],
    ['library', 'list', '--workspace', 'docs/showcase/.ashfoxworkspace'],
    ['library', 'std', 'eject', 'model/rig/biped', '--workspace', 'docs/showcase/.ashfoxworkspace'],
    ['library', 'std', 'catalog', '--domain', 'model'],
  ]) {
    const bad = await commandOutput(badArgs, { cwd: root, timeout: 60000 });
    assert.equal(bad.status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${bad.status}`);
  }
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
    const dup = await commandOutput([...args], { cwd: root, timeout: 60000 });
    assert.equal(dup.status, 2, `Expected exit 2 for ${args.join(' ')}, got ${dup.status}`);
    assert.match(dup.stdout + dup.stderr, new RegExp(`Duplicate ${expectedFlag}`));
  }
  const repeatCatalog = await commandOutput(
    [
      'library',
      'std',
      'catalog',
      '--workspace',
      'docs/showcase/.ashfoxworkspace',
      '--workspace',
      'docs/showcase/.ashfoxworkspace',
      '--json',
    ],
    { cwd: root, timeout: 60000 },
  );
  assert.equal(repeatCatalog.status, 0, repeatCatalog.stderr);
  for (const helpArgs of [
    ['library', '--help'],
    ['help', 'library'],
  ]) {
    const help = await commandOutput(helpArgs, { cwd: root, timeout: 60000 });
    assert.equal(help.status, 0, `${helpArgs.join(' ')}: ${help.stderr}`);
    for (const opt of [
      '--json',
      '--domain <d>',
      '--kind <k>',
      '--limit <n>',
      '--workspace <path>',
      '--to <dir>',
      '--force',
    ]) {
      assert.ok(help.stdout.includes(opt), `missing ${opt}`);
    }
  }

  process.stdout.write(
    `libsearch: ${descriptors.length}/${descriptors.length} stdlib modules + ${AGENT_PROMPTS.length}/${AGENT_PROMPTS.length} multi-genre prompts + options passed\n`,
  );
})();
