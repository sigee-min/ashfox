import assert from 'node:assert/strict';
import { parseAssetSource } from '../../../src/project/program/asset/parse';

const model = (name: string, body: string) => `ashfox 1\nmodel ${name} { ${body} }`;
const entries = 'for i in 0..12 { variant indexed$i {} hitzone indexed$i { bone = Root; } }';
const ids = Array.from({ length: 12 }, (_, i) => 'indexed' + i);
for (const name of ['first', 'second']) {
  const parsed = parseAssetSource(model(name, entries));
  assert.deepEqual(parsed.diagnostics, []);
  const assembly = parsed.unit?.declarations[0];
  assert.ok(assembly?.kind === 'asset');
  assert.deepEqual(
    assembly.variants?.map((item) => item.id),
    ids,
  );
  assert.deepEqual(
    assembly.hitzones?.map((item) => item.id),
    ids,
  );
}

// Count only membership checks for the generated IDs during this synchronous parse.
function measuredParse(source: string) {
  let lookups = 0;
  const has = Set.prototype.has;
  Set.prototype.has = function (key: unknown) {
    if (typeof key === 'string' && key.startsWith('indexed')) lookups++;
    return has.call(this, key);
  };
  try {
    const parsed = parseAssetSource(source);
    return { parsed, lookups };
  } finally {
    Set.prototype.has = has;
  }
}

for (const kind of ['variant', 'hitzone']) {
  const block = kind === 'variant' ? '{}' : '{ bone = Root; }';
  for (const rows of [10, 20]) {
    const expanded = `for i in 0..${rows} { for j in 0..100 { ${kind} indexed\${i}_$j ${block} } }`;
    const duplicate = `${kind} indexed${rows - 1}_99 ${block}`;
    const source = model('large', expanded + ' ' + duplicate);
    const { parsed, lookups } = measuredParse(source);
    assert.equal(parsed.unit, null);
    assert.equal(parsed.diagnostics.length, 1);
    const [issue] = parsed.diagnostics;
    assert.ok(issue);
    assert.equal(issue.code, 'asset.duplicate-' + kind);
    assert.equal(issue.span.start.offset, source.lastIndexOf(duplicate));
    const control = parseAssetSource(model('large', duplicate));
    const asset = control.unit?.declarations[0];
    assert.ok(asset?.kind === 'asset');
    const entry = (kind === 'variant' ? asset.variants : asset.hitzones)?.[0];
    assert.ok(entry);
    assert.equal(
      issue.span.end.offset - issue.span.start.offset,
      entry.span.end.offset - entry.span.start.offset,
    );
    assert.equal(lookups, rows * 100 + 1);
  }
}
