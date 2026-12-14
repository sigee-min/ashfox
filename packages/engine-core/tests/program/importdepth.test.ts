import { createSpriteWorkspaceCache } from '../../src/compiler/directory/cache';
import assert from 'node:assert/strict';
import { SourceInputError } from '../../src/project/source/failure';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';
import { compileWorkspaceSprite } from '../../src/compiler/directory/spriteProducts';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import type { DirectoryFile } from '../../src/project/directory/contract';

const entry = 'root.ashfox';
type Files = Map<string, DirectoryFile>;

const add = (files: Files, name: string, targets: string[], kind = 'module'): void => {
  const path = name + '.ashfox';
  const imports = targets.map((target) => `import "./${target}.ashfox" as ${target};`);
  files.set(path, {
    path,
    source: `ashfox 1\n${kind} ${name} { ${imports.join(' ')} }`,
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
    const { result } = compileWorkspaceSprite(files, entry, createSpriteWorkspaceCache());
    if (!result.ok) throw new SourceInputError(result.diagnostics[0]!);
  },
  structure: (files: Files) => compileDirectoryStructure(files, entry, () => assert.fail(), []),
};

const importCases = [
  [walkers.sound, 'sound.invalid-import', 'sound.missing', 'module'],
  [walkers.sprite, 'sprite.resolve', 'sprite.resolve', 'module'],
  [walkers.structure, 'structure.import', 'structure.import', 'module'],
  [(files: Files) => compileDirectoryVfx(files, entry), 'vfx.import', 'vfx.import', 'vfx'],
] as const;
for (const [walk, invalidCode, missingCode, kind] of importCases) {
  for (const [spec, code] of [
    ['bare.ashfox', invalidCode],
    ['./bad//unit.ashfox', invalidCode],
    ['../escape.ashfox', invalidCode],
    ['./missing.ashfox', missingCode],
  ] as const) {
    const files: Files = new Map();
    add(files, 'root', ['nested'], kind);
    const path = 'nested.ashfox';
    const source = `ashfox 1
module nested {
  import "${spec}" as dep;
}`;
    files.set(path, { path, source });
    assert.throws(
      () => walk(files),
      (error: unknown) => {
        assert.ok(error instanceof SourceInputError);
        assert.equal(error.detail.file, path);
        assert.equal(error.detail.code, code);
        const span = error.detail.span!;
        assert.equal(source.slice(span.start.offset, span.end.offset), JSON.stringify(spec));
        return true;
      },
    );
  }
}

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
