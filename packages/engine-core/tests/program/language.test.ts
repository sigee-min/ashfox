import assert from 'node:assert/strict';
import { describeLanguage, virtualLibraryLogicalPath } from '../../src';
import { LANGUAGE_SCHEMAS } from '../../src/project/program/syntax/schemas';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../src/project/program/syntax/designExtract';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';
import { WORLD_AMBIENCE_STD_MODULE } from '../../src/project/stdlib/resolve';
import { STD_LOOK_LIBRARY } from '../support/look';

const language = describeLanguage();
assert.equal(language.schemaVersion, 1);
assert.equal(JSON.stringify(language), JSON.stringify(describeLanguage()));
assert.deepEqual(
  language.declarations.map(({ id }) => id),
  Object.keys(LANGUAGE_SCHEMAS).sort(),
);
const schemas = new Map(
  Object.values(LANGUAGE_SCHEMAS).map((schema) => [String(schema.id), schema]),
);
const presets = STD_LOOK_LIBRARY.get(WORLD_AMBIENCE_STD_MODULE)!;
const body = presets.slice(presets.indexOf('{') + 1, presets.lastIndexOf('}'));
for (const { id, example, fields } of language.declarations) {
  assert.deepEqual(fields, schemas.get(id)?.fields);
  const parsed = parseAshfoxProgram(example);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.file);
  const statements = parsed.file.top.block.statements;
  const { typedDesigns } = extractExportedDesignData(statements);
  assert.deepEqual(
    [...typedDesigns.values()].map((d) => d.schema),
    [id],
  );
  for (const stmt of statements) {
    if (stmt.kind === 'import')
      assert.ok(STD_LOOK_LIBRARY.has(stmt.path), virtualLibraryLogicalPath(stmt.path));
  }
  // Compile with the rest of the ambient module's mandatory exports.
  const compile = (source: string) =>
    resolveWorldAmbience('test', () => source.replace('export design', body + 'export design'));
  assert.ok(compile(example).ambience);
  assert.throws(() => compile(example.replace('gain = 0.5', 'gain = 2')));
}
