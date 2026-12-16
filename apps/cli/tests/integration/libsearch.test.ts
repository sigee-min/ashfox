'use strict';
import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mock } from 'node:test';
import { loadBundledStdLibrary } from '@ashfox/asset-build';
import {
  describeVirtualModule,
  listVirtualLibraries,
  searchVirtualLibraries,
} from '@ashfox/engine-core';
import { runLibraryCommand } from '../../src/library/cli';

const root = path.resolve(__dirname, '../../../..');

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

// Use distinct source versions under the same specifiers to exercise cold analysis,
// reuse across commands, and invalidation without relying on wall-clock timings.
const ALPHA = 'std/model/analysis_probe/alpha';
const BETA = 'std/model/analysis_probe_extra/beta';
const GAMMA = 'std/sound/analysis_probe/gamma';

const analysisFixture = (version: string) => ({
  [GAMMA]: `ashfox 1 module gamma_${version} { export design BeaconGamma {} }`,
  [BETA]: `ashfox 1 module beta_${version} { export design BeaconBeta {} }`,
  [ALPHA]: `ashfox 1 module alpha_${version} { export design BeaconAlpha {} }`,
});

const testLibraryAnalysisReuse = async (): Promise<void> => {
  const saved = globalThis.ASHFOX_STD_LIBRARY;
  const programLexer: typeof import('../../../../packages/engine-core/src/project/program/syntax/lex') = require('../../../../packages/engine-core/src/project/program/syntax/lex');
  const lex = mock.fn(programLexer.lexProgramSource);
  const lexGetter = mock.getter(programLexer, 'lexProgramSource', () => lex);
  const lexedSources = () => lex.mock.calls.map((call) => call.arguments[0]);
  const run = async <Result>(args: string[], expected: readonly string[]): Promise<Result> => {
    lex.mock.resetCalls();
    const envelope = await libraryJson<Result>(args);
    assert.deepEqual(lexedSources(), expected, args.join(' '));
    assert.ok(envelope.result !== null);
    return envelope.result;
  };
  const failsWithoutLexing = (args: string[], message: RegExp): void => {
    lex.mock.resetCalls();
    assert.throws(() => runLibraryCommand(['library', ...args]), message);
    assert.deepEqual(lexedSources(), [], args.join(' '));
  };
  type FixtureModule = { readonly specifier: string; readonly unitId: string };
  type FixtureBatch = { readonly modules: readonly FixtureModule[] };
  const allSpecifiers = [ALPHA, BETA, GAMMA] as const;
  try {
    const showFixture = analysisFixture('show');
    globalThis.ASHFOX_STD_LIBRARY = showFixture;
    assert.deepEqual(await run(['list'], []), {
      namespaces: [{ namespace: 'std', moduleCount: 3, domains: ['model', 'sound'] }],
    });
    failsWithoutLexing(
      ['stdd', 'show', 'model/analysis_probe/alpha'],
      /Unknown library namespace "stdd".*std/,
    );
    failsWithoutLexing(['std', 'show', 'model/analysis_probe/alpah'], /Unknown module .*alpha/);
    failsWithoutLexing(['stdd', 'search', 'beacon'], /Unknown library namespace "stdd"/);
    failsWithoutLexing(
      ['std', 'catalog', '--workspace', path.join(root, 'package.json')],
      /Expected \.ashfoxworkspace or \.ashfoxworkspace\.mjs/,
    );
    const shown = await run<FixtureModule>(
      ['std', 'show', '/model/analysis_probe/alpha.ashfox'],
      [showFixture[ALPHA]],
    );
    assert.equal(shown.unitId, 'alpha_show');
    assert.equal(shown.specifier, ALPHA);
    const afterShow = await run<FixtureBatch>(
      ['std', 'list'],
      [showFixture[BETA], showFixture[GAMMA]],
    );
    assert.deepEqual(
      afterShow.modules.map((module) => module.specifier),
      allSpecifiers,
    );

    const listFixture = analysisFixture('list');
    globalThis.ASHFOX_STD_LIBRARY = listFixture;
    const prefix = await run<FixtureBatch>(
      ['std', 'list', '/std/model/analysis_probe/'],
      [listFixture[ALPHA]],
    );
    assert.deepEqual(
      prefix.modules.map((module) => module.specifier),
      [ALPHA],
    );
    assert.deepEqual((await run<FixtureBatch>(['std', 'list', 'nonexistent'], [])).modules, []);
    assert.deepEqual(
      (
        await run<FixtureBatch>(['std', 'list'], [listFixture[BETA], listFixture[GAMMA]])
      ).modules.map((module) => module.specifier),
      allSpecifiers,
    );

    const catalogFixture = analysisFixture('catalog');
    globalThis.ASHFOX_STD_LIBRARY = catalogFixture;
    const catalog = await run<FixtureBatch>(
      ['std', 'catalog'],
      allSpecifiers.map((spec) => catalogFixture[spec]),
    );
    assert.deepEqual(
      catalog.modules.map((module) => module.specifier),
      allSpecifiers,
    );
    assert.equal(catalog.modules[0]?.unitId, 'alpha_catalog');

    const searchFixture = analysisFixture('search');
    globalThis.ASHFOX_STD_LIBRARY = searchFixture;
    const search = await run<SearchResult>(
      ['std', 'search', 'beacon'],
      allSpecifiers.map((spec) => searchFixture[spec]),
    );
    assert.deepEqual(search.matches.map((match) => match.specifier).sort(), allSpecifiers);
    assert.deepEqual(await run<SearchResult>(['std', 'search', 'beacon'], []), search);
    assert.equal(
      (await run<FixtureModule>(['std', 'show', 'model/analysis_probe/alpha'], [])).unitId,
      'alpha_search',
    );
    assert.deepEqual(
      (await run<FixtureBatch>(['std', 'list'], [])).modules.map((module) => module.specifier),
      allSpecifiers,
    );
    assert.deepEqual(
      (await run<FixtureBatch>(['std', 'catalog'], [])).modules.map((module) => module.specifier),
      allSpecifiers,
    );

    const revised = 'ashfox 1 module updated { export design Signal {} }';
    const previousDescriptor = listVirtualLibraries(new Map(Object.entries(searchFixture))).find(
      (descriptor) => descriptor.specifier === ALPHA,
    );
    globalThis.ASHFOX_STD_LIBRARY = { ...searchFixture, [ALPHA]: revised };
    assert.equal(
      (await run<FixtureModule>(['std', 'show', 'model/analysis_probe/alpha'], [revised])).unitId,
      'updated',
    );
    assert.deepEqual(
      (await run<SearchResult>(['std', 'search', 'beacon'], [])).matches
        .map((match) => match.specifier)
        .sort(),
      [BETA, GAMMA],
    );
    assert.equal(
      (await run<SearchResult>(['std', 'search', 'signal'], [])).matches[0]?.specifier,
      ALPHA,
    );
    assert.equal(previousDescriptor?.unitId, 'alpha_search');

    // Neither a metadata-only scan nor an expired cache entry can return a stale analysis.
    // Exercise both the entry budget and the retained source-size budget independently.
    for (const [count, source] of [
      [1024, 'ashfox 1 module overflow {}'],
      [64, `ashfox 1 module overflow {} /*${'x'.repeat(17_000)}*/`],
    ] as const) {
      lex.mock.resetCalls();
      const overflow = new Map(
        Array.from({ length: count }, (_, i) => [`std/model/cache_probe/m_${i}`, source]),
      );
      assert.equal(listVirtualLibraries(overflow).length, count);
      assert.deepEqual(lexedSources(), []);
      assert.equal(
        (await run<FixtureModule>(['std', 'show', 'model/analysis_probe/alpha'], [revised])).unitId,
        'updated',
      );
    }

    globalThis.ASHFOX_STD_LIBRARY = {};
    assert.deepEqual(await run(['list'], []), {
      namespaces: [{ namespace: 'std', moduleCount: 0, domains: [] }],
    });
    assert.deepEqual((await run<FixtureBatch>(['std', 'catalog'], [])).modules, []);
  } finally {
    lexGetter.mock.restore();
    globalThis.ASHFOX_STD_LIBRARY = saved;
  }
};

void (async () => {
  await testLibraryAnalysisReuse();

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
  for (const removedTree of ['OakTree', 'BirchTree', 'PineTree', 'TreeSurface']) {
    const removedRes = await searchJson(['search', removedTree, '--limit', '3']);
    assert.equal(
      removedRes.result!.matches.some((m) => m.module === 'model/nature/foliage'),
      false,
      `${removedTree} removed from std/model/nature/foliage`,
    );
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

  process.stdout.write(
    `libsearch: ${descriptors.length}/${descriptors.length} stdlib modules + ${AGENT_PROMPTS.length}/${AGENT_PROMPTS.length} multi-genre prompts passed\n`,
  );
})();
