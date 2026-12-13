import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRuntimeReads } from './ciRuntimeReads.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const scan = (source) =>
  scanRuntimeReads(path.join(ROOT, 'packages/engine-core/tests/fixture.test.ts'), source, ROOT);

// Round 2 Finding 1: imported-constant resolution must terminate on runtime-valid cycles and fail closed.
{
  const cycleFiles = new Map([
    [
      path.join(ROOT, 'packages/engine-core/tests/cycleA.ts'),
      "import { B } from './cycleB'; export const A = false ? B : 'packages/library/std/a.ashfox';",
    ],
    [
      path.join(ROOT, 'packages/engine-core/tests/cycleB.ts'),
      "import { A } from './cycleA'; export const B = false ? A : 'packages/library/std/b.ashfox';",
    ],
  ]);
  const loadCycle = (from, spec) => {
    const target = path.resolve(path.dirname(from), `${spec}.ts`);
    const source = cycleFiles.get(target);
    return source === undefined ? null : { file: target, source };
  };
  const cycleRes = scanRuntimeReads(
    path.join(ROOT, 'packages/engine-core/tests/cycle.test.ts'),
    "import fs from 'node:fs'; import { A } from './cycleA'; fs.readFileSync(A);",
    ROOT,
    loadCycle,
  );
  assert.equal(cycleRes.always, true, 'runtime-valid import cycle must terminate and fail closed');
}

// Round 2 Finding 2: fail closed when a path catalog can be mutated, aliased, spread, or passed to an unknown call.
assert.deepEqual(
  scan(
    "import fs from 'fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; for (const entry of catalog) fs.readFileSync(entry.file);",
  ),
  { roots: new Set(['packages/library/std/a.ashfox']), spawnsCli: false, always: false },
);
for (const mutated of [
  "import fs from 'fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; catalog[0].file = 'docs/showcase/a.ashfox'; for (const entry of catalog) fs.readFileSync(entry.file);",
  "import fs from 'fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; for (const entry of catalog) { entry.file = 'docs/showcase/a.ashfox'; fs.readFileSync(entry.file); }",
  "import fs from 'fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; mutate(catalog); for (const entry of catalog) fs.readFileSync(entry.file);",
  "import fs from 'fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; const copy = [...catalog]; copy[0].file = 'docs/showcase/a.ashfox'; for (const entry of catalog) fs.readFileSync(entry.file);",
  "import fs from 'fs'; const catalog = [{ file: 'packages/library/std/a.ashfox' }]; const alias = catalog; for (const entry of catalog) fs.readFileSync(entry.file);",
  "import fs from 'fs'; const files = ['packages/library/std/a.ashfox']; files.push('docs/showcase/a.ashfox'); for (const f of files) fs.readFileSync(f);",
]) {
  assert.equal(scan(mutated).always, true, `mutated catalog must fail closed: ${mutated}`);
}

const scanRecursiveDirents = (beforeRead = '') =>
  scan(`
    import fs from 'node:fs';
    import path from 'node:path';
    const repo = path.resolve(__dirname, '../../..');
    for (const base of ['packages/library/sdk', 'packages/engine-core/src']) {
      for (const entry of fs.readdirSync(path.join(repo, base), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || entry.name.endsWith('.json')) continue;
        ${beforeRead}
        const file = path.join(entry.parentPath, entry.name);
        fs.readFileSync(file, 'utf8');
      }
    }
  `);
assert.deepEqual(scanRecursiveDirents(), {
  roots: new Set(['packages/library/sdk', 'packages/engine-core/src']),
  spawnsCli: false,
  always: false,
});
assert.equal(scanRecursiveDirents("entry.parentPath = 'docs/showcase';").always, true);
assert.equal(scanRecursiveDirents("[entry.parentPath] = ['docs/showcase'];").always, true);
assert.equal(scanRecursiveDirents('mutate(entry);').always, true);
