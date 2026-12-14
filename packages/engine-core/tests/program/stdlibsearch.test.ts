import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  listVirtualLibraries,
  searchVirtualLibraries,
  virtualLibrarySpecifierFromPath,
} from '../../src';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'packages/library/std');

const walkStdDisk = (
  dir: string,
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkStdDisk(full, nextRel, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${nextRel}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const virtualLibs = walkStdDisk(STD_DIR);
const stdSourceFiles = fs
  .readdirSync(STD_DIR, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ashfox'));
assert.ok(stdSourceFiles.length > 0, 'Expected stdlib sources under packages/library/std');
assert.equal(virtualLibs.size, stdSourceFiles.length);
assert.ok(virtualLibs.has('std/sprite/tile/flora'));

// 1. Edge cases: empty, whitespace, punctuation, unmatched, non-positive limits.
assert.deepEqual(searchVirtualLibraries(virtualLibs, ''), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, '   \t\n '), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, '///...---'), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'zzzz_nonexistent_xyzzy'), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'biped', { limit: 0 }), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'biped', { limit: -3 }), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'biped', { limit: Number.NaN }), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'biped', { namespace: 'other' }), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'constructor'), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'toString'), []);
assert.deepEqual(searchVirtualLibraries(virtualLibs, 'biped', { kind: 'constructor' }), []);

// 2. Determinism across insertion order and repeated calls + deterministic tie-breaking.
const reversedLibs = new Map([...virtualLibs.entries()].reverse());
const runA = searchVirtualLibraries(virtualLibs, 'medieval knight rpg', { limit: 10 });
const runB = searchVirtualLibraries(reversedLibs, 'medieval knight rpg', { limit: 10 });
assert.deepEqual(runA, runB);
assert.ok(runA.length >= 3);
const dictionary = runA.find((hit) => hit.specifier === 'std/core/index');
assert.equal(dictionary?.score, 54);
const beds = runA.find((hit) => hit.specifier === 'std/core/ambience/presets');
assert.equal(beds?.score, 53);
assert.deepEqual(beds?.matchedExports, []);
assert.deepEqual(dictionary?.matchedKeywords, ['medieval', 'rpg']);
assert.deepEqual(
  dictionary?.params.find((p) => p.name === 'rpg'),
  {
    name: 'rpg',
    type: 'string',
    defaultValue: '"quest npc potion loot medieval"',
  },
);

const tieLibs = new Map<string, string>([
  ['std/model/prop/beta', 'ashfox 1\nmodule beta { export component AlphaPart { } }'],
  ['std/model/prop/alpha', 'ashfox 1\nmodule alpha { export component AlphaPart { } }'],
]);
const tieResults = searchVirtualLibraries(tieLibs, 'AlphaPart');
assert.deepEqual(
  tieResults.map((r) => r.specifier),
  ['std/model/prop/alpha', 'std/model/prop/beta'],
);
assert.equal(tieResults[0]!.score, tieResults[1]!.score);

// 3. Field ranking: exact module/id > export name > category > params > leading comments > inline comments.
const rankingLibs = new Map<string, string>([
  [
    'std/model/prop/inline_only',
    'ashfox 1\nmodule inline_only {\n  export component A { }\n  // beacon keyword in inline comment\n}',
  ],
  [
    'std/model/prop/leading_doc',
    '// beacon keyword in leading docstring\nashfox 1\nmodule leading_doc {\n  export component B { }\n}',
  ],
  [
    'std/model/prop/param_hit',
    'ashfox 1\nmodule param_hit {\n  params { beacon = 1; }\n  export component C { }\n}',
  ],
  [
    'std/model/prop/export_hit',
    'ashfox 1\nmodule export_hit {\n  export component SignalBeacon { }\n}',
  ],
  ['std/model/prop/beacon', 'ashfox 1\nmodule beacon {\n  export component Lamp { }\n}'],
]);
const ranked = searchVirtualLibraries(rankingLibs, 'beacon');
assert.deepEqual(
  ranked.map((r) => r.id),
  [
    'model/prop/beacon',
    'model/prop/export_hit',
    'model/prop/param_hit',
    'model/prop/leading_doc',
    'model/prop/inline_only',
  ],
);

// String literals containing // or /* must not be indexed as comments.
const stringCommentLibs = new Map<string, string>([
  [
    'std/structure/prop/str_only',
    'ashfox 1\nmodule str_only {\n  palette { p = "http://not_a_comment"; }\n  export prefab P { }\n}',
  ],
]);
const strCommentHit = searchVirtualLibraries(stringCommentLibs, 'not_a_comment');
assert.equal(strCommentHit.length, 1);

// 4. Domain and kind filters across stdlib export kinds and categories.
const rigHits = searchVirtualLibraries(virtualLibs, 'biped', { domain: 'model', kind: 'rig' });
assert.equal(rigHits[0]?.id, 'model/rig/biped');
assert.ok(rigHits.every((r) => r.domain === 'model'));

const hookHits = searchVirtualLibraries(virtualLibs, 'spawn', { kind: 'hook' });
assert.ok(hookHits.length >= 2);
assert.ok(hookHits.every((r) => r.exports.some((e) => e.kind === 'schema')));

const paletteHits = searchVirtualLibraries(virtualLibs, 'medieval', { kind: 'palette' });
assert.ok(paletteHits.some((r) => r.id === 'core/palette/medieval'));
assert.ok(!paletteHits.some((r) => r.id === 'core/material/metal'));

const materialHits = searchVirtualLibraries(virtualLibs, 'oak', { kind: 'material' });
assert.ok(materialHits.some((r) => r.id === 'core/material/wood'));
assert.ok(materialHits.some((r) => r.id === 'sprite/tile/wood'));

const soundHits = searchVirtualLibraries(virtualLibs, 'magic_cast', {
  domain: 'sound',
  kind: 'voice',
});
assert.equal(soundHits[0]?.id, 'sound/rpg/magic_cast');

const vfxHits = searchVirtualLibraries(virtualLibs, 'slash', { domain: 'vfx', kind: 'vfx' });
assert.equal(vfxHits[0]?.id, 'vfx/melee/slash');

const motionHits = searchVirtualLibraries(virtualLibs, 'staff', { kind: 'motion' });
assert.equal(motionHits[0]?.id, 'model/motion/humanoid/staff');

const archeryHits = searchVirtualLibraries(virtualLibs, 'archery', {
  domain: 'model',
  kind: 'motion',
});
assert.equal(archeryHits[0]?.id, 'model/motion/archery');

const structureHits = searchVirtualLibraries(virtualLibs, 'archway', {
  domain: 'structure',
  kind: 'prefab',
});
assert.equal(structureHits[0]?.id, 'structure/arch/medieval');

// 5. Structured match payload assertions (exports, params, matchedExports, matchedKeywords, namespace).
const footstepHit = searchVirtualLibraries(virtualLibs, 'stone_tap', { limit: 1 })[0];
assert.ok(footstepHit);
assert.equal(footstepHit.namespace, 'std');
assert.equal(footstepHit.id, 'sound/foley/footstep');
assert.ok(footstepHit.params.some((p) => p.name === 'pitch'));
assert.ok(footstepHit.matchedExports.includes('stone_tap'));
assert.ok(footstepHit.matchedKeywords.includes('stone'));
assert.ok(footstepHit.matchedKeywords.includes('tap'));
assert.ok(footstepHit.score > 0);

const themeHits = searchVirtualLibraries(virtualLibs, 'theme', { limit: 10 });
const themeIds = new Set(themeHits.map((r) => r.id));
assert.ok(themeIds.has('core/theme/medieval_kingdom'));
