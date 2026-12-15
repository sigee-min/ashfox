import assert from 'node:assert/strict';
import { resolveStampKits, stampAliases } from '../../src/compiler/world/stampKits';
import { createRecordScope } from '../../src/project/stdlib/records';
import { STD_LOOK_LIBRARY } from '../support/look';

const source = STD_LOOK_LIBRARY.get('std/world/kit/civil')!;
const read = (text: string) =>
  resolveStampKits(createRecordScope(['local.ashfox'], () => text).records);
const local = read(
  source
    .replaceAll('bridge_arch', 'span')
    .replace('design = deck_slice', 'design = tread')
    .replace('repeat = column', 'repeat = edge_column'),
);
assert.equal(local.arch.deck!.ref, 'span.tread');
assert.equal(local.arch.end!.repeat, 'edge_column');
assert.ok(stampAliases(local).has('span'));
assert.ok(!stampAliases(local).has('bridge_arch'));
assert.equal(read(source).arch.deck!.ref, 'bridge_arch.deck_slice');
assert.throws(() => read(source.replace('repeat = cell', 'repeat = edge')), /Invalid or duplicate/);
assert.throws(() => read(source.replace('style = ford', 'style = arch')), /Duplicate stamp kit/);
assert.throws(() => read(source.replace(/.*name = tower;.*/, '')), /Missing fort slot/);
assert.throws(() => read(source.replace(/.*name = pier;.*/, '')), /Incomplete bridge/);
