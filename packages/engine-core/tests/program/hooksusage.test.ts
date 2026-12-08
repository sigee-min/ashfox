import assert from 'node:assert/strict';
import {
  checkWorkspaceModularity,
  type ModularityFileInput,
} from '../../src/hooks/modularityGuard';

const moduleFile = (id: string, schemas: readonly string[], body = ''): ModularityFileInput => ({
  path: `modules/${id}.ashfox`,
  source: `ashfox 1
module ${id} {
${schemas.map((name) => `  export schema ${name} : anchor { field label : string; }`).join('\n')}
${body}
}`,
});

const entryFile = (
  id: string,
  imports: readonly (readonly [module: string, alias: string])[],
  refs: readonly string[],
): ModularityFileInput => ({
  path: `models/${id}.ashfox`,
  source: `ashfox 1
model ${id} {
${imports.map(([mod, alias]) => `  import "../modules/${mod}.ashfox" as ${alias};`).join('\n')}
${refs.map((ref, i) => `  anchor ${id}_${i} : ${ref} { at = (${i}u, 0u, 0u); }`).join('\n')}
}`,
});

const unusedSchemas = (files: readonly ModularityFileInput[]): readonly string[] =>
  checkWorkspaceModularity(files)
    .diagnostics.filter((d) => d.code === 'modular.unused-schema')
    .map((d) => d.token);

// 1. Local, canonical and alias-qualified uses resolve per module, independent of file order.
{
  const files = [
    moduleFile('loot', ['Chest', 'Crate', 'Dead', 'Local'], '  anchor spot : Local { }'),
    // Same schema names as `loot`: a use of one module must not leak into the other.
    moduleFile('trap', ['Chest', 'Crate', 'Spike']),
    moduleFile('gate', ['Door', 'Lock']),
    moduleFile('decoy', ['Other']),
    // One alias name bound to different modules in different files.
    entryFile('fox', [['loot', 'x']], ['x.Chest']),
    entryFile('owl', [['trap', 'x']], ['x.Crate']),
    // Two aliases of the same module in one file.
    entryFile(
      'elk',
      [
        ['loot', 'a'],
        ['trap', 'b'],
        ['trap', 'c'],
      ],
      ['a.Crate', 'b.Spike', 'c.Missing'],
    ),
    // The canonical `gate.Door` name counts as a use even when the alias resolves elsewhere.
    entryFile('bat', [['decoy', 'gate']], ['gate.Door']),
  ];
  const expected = [
    'modules/decoy.ashfox#schema:decoy.Other',
    'modules/gate.ashfox#schema:gate.Lock',
    'modules/loot.ashfox#schema:loot.Dead',
    'modules/trap.ashfox#schema:trap.Chest',
  ];
  assert.deepEqual(unusedSchemas(files), expected);
  assert.deepEqual(checkWorkspaceModularity([...files].reverse()), checkWorkspaceModularity(files));
}

// 2. Module-only workspaces skip unused exports only when the caller opts in.
{
  const modules = [moduleFile('loot', ['Chest']), moduleFile('trap', ['Spike'])];
  assert.equal(unusedSchemas(modules).length, 2);
  assert.deepEqual(
    checkWorkspaceModularity(modules, { ignoreUnreferencedModuleExportsWhenNoEntries: true })
      .diagnostics,
    [],
  );
}

/** Counts Set membership probes, the operation a per-schema workspace scan repeats per file. */
const countSetProbes = (run: () => void): number => {
  const original = Set.prototype.has;
  let probes = 0;
  Set.prototype.has = function (this: Set<unknown>, value: unknown): boolean {
    probes += 1;
    return original.call(this, value);
  };
  try {
    run();
  } finally {
    Set.prototype.has = original;
  }
  return probes;
};

// 3. Scale: doubling modules with unused schemas doubles the work instead of quadrupling it.
{
  // Keeps each entry below the authored source length limit.
  const MODULES_PER_ENTRY = 50;
  const probesFor = (count: number): number => {
    const ids = Array.from({ length: count }, (_, i) => `m${String(i).padStart(4, '0')}`);
    const files = [
      ...ids.map((id) => moduleFile(id, ['Used', 'DeadA', 'DeadB'])),
      ...Array.from({ length: count / MODULES_PER_ENTRY }, (_, hub) => {
        const imported = ids.slice(hub * MODULES_PER_ENTRY, (hub + 1) * MODULES_PER_ENTRY);
        return entryFile(
          `hub${hub}`,
          imported.map((id) => [id, `${id}_ref`] as const),
          imported.map((id) => `${id}_ref.Used`),
        );
      }),
    ];
    let unused: readonly string[] = [];
    const probes = countSetProbes(() => {
      unused = unusedSchemas(files);
    });
    assert.deepEqual(
      unused,
      ids.flatMap((id) =>
        ['DeadA', 'DeadB'].map((name) => `modules/${id}.ashfox#schema:${id}.${name}`),
      ),
    );
    return probes;
  };
  const [small, large] = [probesFor(200), probesFor(400)];
  assert.ok(
    large <= small * 2.1,
    `schema-use checks must scale linearly: ${small} probes at 200 modules, ${large} at 400`,
  );
}
