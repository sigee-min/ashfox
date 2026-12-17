import { testThemes } from '../support/look';
import assert from 'node:assert/strict';
import { resolveStampKits, stampAliases } from '../../src/compiler/world/civilBlocks';
import { createRecordScope } from '../../src/project/stdlib/records';
import { testBridgeProfiles, STD_LOOK_LIBRARY } from '../support/look';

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

const rural = testBridgeProfiles.forRoad(testThemes.rural);
const paved = testBridgeProfiles.forRoad(testThemes.modern_urban);
const other = testBridgeProfiles.forRoad();
for (const span of [9, 10, 11]) {
  for (const clearance of [2.19, 2.2, 2.21]) {
    assert.equal(rural(span, clearance).kit, span <= 10 && clearance < 2.2 ? 'ford' : 'timber');
    assert.equal(paved(span, clearance).kit, 'girder');
    assert.equal(other(span, clearance).kit, span >= 11 ? 'arch' : 'timber');
  }
}
assert.equal(testBridgeProfiles.authored('local.ashfox').kit, 'arch');
assert.equal(testBridgeProfiles.authored('local.ashfox', 'timber').kit, 'timber');
assert.throws(() => testBridgeProfiles.authored('local.ashfox', 'unknown'), /Unknown bridge style/);
