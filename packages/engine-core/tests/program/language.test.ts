import { growthSchemas } from '../../src/project/world/growthSchema';
import { dressingSchemas } from '../../src/project/world/dressingSchema';
import { fixtureSchemas } from '../../src/project/world/fixtureSchema';
import { ambienceSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import {
  describeLanguage,
  virtualLibrarySpecifierFromPath,
  virtualLibraryLogicalPath,
} from '../../src';
import { parseStructureSource } from '../../src/project/structure/parse';
import { LANGUAGE_SCHEMAS } from '../../src/project/program/syntax/schemas';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../src/project/program/syntax/designExtract';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';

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
const presets = STD_LOOK_LIBRARY.get(ambienceSpec)!;
const body = presets.slice(presets.indexOf('{') + 1, presets.lastIndexOf('}'));
for (const { id, example, fields, kinds } of language.declarations) {
  assert.deepEqual(fields, schemas.get(id)?.fields);
  if (id === LANGUAGE_SCHEMAS.asset_traits.id) {
    assert.deepEqual(kinds, ['model', 'structure']);
    const parse = (source: string) => parseStructureSource(source, 'sample.ashfox');
    assert.equal(parse(example).traits.clearance, 0.5);
    assert.throws(() => parse(example.replace('0.5m', '-1m')));
    continue;
  }
  const parsed = parseAshfoxProgram(example);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.file);
  const statements = parsed.file.top.block.statements;
  const { typedDesigns } = extractExportedDesignData(statements);
  assert.deepEqual(
    [...typedDesigns.values()].map((d) => d.schema),
    [id],
  );
  if (
    [
      'ambience_query',
      'ambience_when',
      'ambience_rule',
      'ambience_rules',
      'weather_preset',
      'ambient_effect',
      'sound_layout',
      'particle_layout',
      'look_preset',
      'water_preset',
      'camera_preset',
      'vfx_palette',
    ].includes(id) ||
    Object.hasOwn(fixtureSchemas, id) ||
    Object.hasOwn(growthSchemas, id) ||
    Object.hasOwn(dressingSchemas, id)
  ) {
    assert.ok(parseAshfoxProgram(example.replace(/\w+ = /, 'unexpected = ')).diagnostics.length);
    continue;
  }
  if (id === 'search_terms') {
    assert.ok(
      parseAshfoxProgram(example.replace('[music, melody, tune]', '42')).diagnostics.length,
    );
    continue;
  }
  if (id === 'leaf_cluster') {
    assert.ok(parseAshfoxProgram(example.replace('lobed', 'unknown')).diagnostics.length);
    continue;
  }
  if (id === 'surface' || id === 'surface_flags') {
    assert.ok(parseAshfoxProgram(example.replace('wet = true', 'wet = 2')).diagnostics.length);
    continue;
  }
  if (id === 'surface_texture' || id === 'texture_layer' || id === 'texture_roughness') {
    const invalid = example.replace(/kernel = \w+|base = 0.9/, 'kernel = unknown');
    assert.ok(parseAshfoxProgram(invalid).diagnostics.length);
    continue;
  }
  if (id === 'asset_ref') {
    assert.ok(
      parseAshfoxProgram(example.replace('source = board', 'source = missing')).diagnostics.length,
    );
    continue;
  }
  for (const stmt of statements) {
    if (stmt.kind === 'import')
      assert.ok(STD_LOOK_LIBRARY.has(stmt.path), virtualLibraryLogicalPath(stmt.path));
  }
  // Only the ambience module is augmented with the example.
  const compile = (source: string) =>
    resolveWorldAmbience('test', (lookup) => {
      const spec = virtualLibrarySpecifierFromPath(lookup);
      return spec === ambienceSpec
        ? source.replace('export design', body + 'export design')
        : spec
          ? STD_LOOK_LIBRARY.get(spec)
          : undefined;
    });
  assert.ok(compile(example).ambience);
  if (id === 'block') {
    assert.throws(() => compile(example.replace('form = stair', 'form = statue')), {
      name: 'SourceFailureError',
      message: 'Expected enum, got statue.',
    });
  } else if (id === 'block_box') {
    assert.throws(() => compile(example.replace('(4,8,4)', '(4,8)')), {
      name: 'SourceFailureError',
      message: 'Expected vec3, got (4, 8).',
    });
  } else if (id === 'ambience_layer' || id === 'ambience_preset') {
    assert.throws(() => compile(example.replace('gain = 0.5', 'gain = 2')));
  } else {
    const invalid = example.replace(/\w+ = /, 'unexpected = ');
    assert.notEqual(invalid, example, id);
    assert.throws(() => compile(invalid), { name: 'SourceFailureError' }, id);
  }
}
