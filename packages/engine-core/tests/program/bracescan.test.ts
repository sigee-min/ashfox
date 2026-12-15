import assert from 'node:assert/strict';
import { analyzeModularityFile } from '../../src/hooks/modularityScan';
import { describeVirtualModule, extractSourceImports } from '../../src';

// Brace and statement scanners must count only symbol tokens: string literals that
// spell "{", "}" or ";" are values, not structure.

// 1. Virtual module description keeps exports declared after a brace-like string.
const moduleSource = [
  'module braces {',
  '  export resource Open : material { label: "{"; }',
  '  export resource Close : material { label: "}"; }',
  '  export resource Semi : material { label: ";"; }',
  '  export resource Tail : material { }',
  '}',
].join('\n');
assert.deepEqual(
  describeVirtualModule('std/model/test/braces', moduleSource).exports.map((e) => e.name),
  ['Open', 'Close', 'Semi', 'Tail'],
);

// 2. Import extraction skips blocks with brace-like strings and still sees later imports.
const importSource = [
  'module braces {',
  '  prefab door { label: "{"; }',
  '  import "std/model/rig/biped" as biped;',
  '  "{" ;',
  '  import "std/model/prop/crate" as crate;',
  '}',
].join('\n');
assert.deepEqual(extractSourceImports(importSource), [
  'std/model/rig/biped',
  'std/model/prop/crate',
]);

// 3. The modularity hook scan records every block after a brace-like string.
const facts = analyzeModularityFile(
  {
    path: 'assets/models/braces.ashfox',
    source: [
      'model braces {',
      '  prefab open { label: "{"; }',
      '  prefab close { label: "}"; }',
      '  palette { a: "{"; }',
      '  prefab tail { }',
      '}',
    ].join('\n'),
  },
  new Set(),
);
assert.deepEqual(
  facts.blocks.map((b) => `${b.kind}:${b.id}`),
  ['prefab:open', 'prefab:close', 'palette:palette', 'prefab:tail'],
);
