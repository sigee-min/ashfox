import assert from 'node:assert/strict';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';
import { compileDirectorySprite } from '../../src/compiler/directory/sprite';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import type { DirectoryFile } from '../../src/project/directory/contract';

const entry = 'root.ashfox';
type Files = Map<string, DirectoryFile>;

const add = (files: Files, name: string, targets: string[]): void => {
  const path = name + '.ashfox';
  const imports = targets.map((target) => `import "./${target}.ashfox" as ${target};`);
  files.set(path, {
    path,
    source: `ashfox 1\nmodule ${name} { ${imports.join(' ')} }`,
  });
};

// A final missing import proves the walker accepted the entire diamond before hygiene checks.
const diamond = (length: number, sharedFirst: boolean, tail: number): Files => {
  const files: Files = new Map();
  const shared = 'unit' + (length - 1 - tail);
  add(files, 'root', [...(sharedFirst ? [shared, 'unit1'] : ['unit1', shared]), 'missing']);
  for (let i = 1; i < length; i++) {
    add(files, 'unit' + i, i + 1 < length ? ['unit' + (i + 1)] : []);
  }
  return files;
};

const walkers = {
  sound: (files: Files) => prepareDirectorySound(files, entry),
  sprite: (files: Files) => {
    const { result } = compileDirectorySprite(files, entry, new Map());
    if (!result.ok) throw new Error(result.diagnostics[0]!.actual);
  },
  structure: (files: Files) => compileDirectoryStructure(files, entry, () => assert.fail(), []),
};

for (const [grammar, walk] of Object.entries(walkers)) {
  const depthError =
    grammar === 'sound'
      ? /unit32\.ashfox: sound\.depth: Import depth exceeds 32/
      : /depth exceeds 32/;
  for (const sharedFirst of [true, false]) {
    for (const tail of [0, 2]) {
      const label = JSON.stringify({ grammar, sharedFirst, tail });
      assert.throws(() => walk(diamond(32, sharedFirst, tail)), /missing\.ashfox/, label);
      assert.throws(() => walk(diamond(33, sharedFirst, tail)), depthError, label);
    }
  }
  const cycle = diamond(32, true, 0);
  add(cycle, 'unit31', ['root']);
  assert.throws(() => walk(cycle), /cycle/i, grammar);
}
