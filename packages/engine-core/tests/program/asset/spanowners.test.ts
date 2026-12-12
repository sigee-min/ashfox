import assert from 'node:assert/strict';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import type { SourceSpan } from '../../../src/project/source/contract';
import { body, mount, rig, root, workspaceFailure, workspaceFor } from './parserfixture';

const start = rig.indexOf('  export skeleton');
const end = rig.indexOf('  export motion');
const contract = rig.slice(0, start) + rig.slice(end);
const skeleton = `ashfox 1
module chassis {
  import "./rig.ashfox" as r;
${rig.slice(start, end).replace('implements DragonRig', 'implements r.DragonRig')}
}`;
const assembly = root
  .replace('  settings', '  import "./chassis.ashfox" as c;\n  settings')
  .replace('r.Adult', 'c.Adult')
  .replace('m.Mount as mount', 'm.PrismFin as prism')
  .replace('-> mount.wing', '-> prism.wing');
const fin = mount.replace('component Mount', 'component PrismFin');
const result = workspaceFailure(
  workspaceFor(assembly, { rig: contract, mount: fin }, [
    { path: 'dragon/chassis.ashfox', source: skeleton },
  ]),
);
assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
const { hir } = result;

const checkOwner = (
  location: { sourcePath: string; span: SourceSpan },
  file: string,
  source: string,
  prefix: string,
) => {
  assert.equal(location.sourcePath, 'dragon/' + file + '.ashfox');
  const { start, end } = location.span;
  const text = source.slice(start.offset, end.offset);
  assert.ok(text.startsWith(prefix), JSON.stringify({ prefix, text }));
};

const built = instantiateAsset(hir);
assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
assert.equal(built.ir.bones.length, 2);
for (const bone of built.ir.bones) checkOwner(bone, 'rig', contract, 'joint ' + bone.id);
assert.equal(built.ir.instances.length, 2);
for (const instance of built.ir.instances) {
  const isBody = instance.id === 'body';
  checkOwner(instance, 'main', assembly, isBody ? 'use b.Body as body' : 'use m.PrismFin as prism');
  const file = isBody ? 'body' : 'mount';
  const source = isBody ? body : fin;
  checkOwner(instance.socketEndpoints[0]!, file, source, 'bind socket');
  checkOwner(instance.geometry[0]!, file, source, isBody ? 'cube body' : 'bone anchor');
}

const component = Object.values(hir.components).find((item) => item.symbol.name === 'PrismFin')!;
const socketBindings = component.socketBindings.map((binding) => ({
  ...binding,
  frame: { ...binding.frame, xAxis: binding.frame.yAxis },
}));
const failed = instantiateAsset({
  ...hir,
  components: {
    ...hir.components,
    [component.symbol.key]: { ...component, socketBindings },
  },
});
assert.ok(!failed.ok);
assert.deepEqual(
  failed.diagnostics.map((d) => d.code),
  ['asset.connection-frame'],
);
const error = failed.diagnostics[0]!;
checkOwner(
  { sourcePath: error.path, span: error.span },
  'main',
  assembly,
  'connect skeleton.wing -> prism.wing',
);

const chassis = Object.values(hir.skeletons)[0]!;
const chest = chassis.binds.chest!;
const binds = { ...chassis.binds, chest: { ...chest, xAxis: chest.yAxis } };
const invalidRest = instantiateAsset({
  ...hir,
  skeletons: { [chassis.symbol.key]: { ...chassis, binds } },
});
assert.ok(!invalidRest.ok);
const restError = invalidRest.diagnostics.find((d) => d.code === 'asset.invalid-rest-frame')!;
checkOwner({ sourcePath: restError.path, span: restError.span }, 'rig', contract, 'joint chest');

const missingRoot = instantiateAsset({ ...hir, rootPath: 'dragon/chassis.ashfox' });
assert.ok(!missingRoot.ok);
const entryError = missingRoot.diagnostics[0]!;
assert.equal(entryError.code, 'asset.root-entry');
assert.equal(entryError.path, hir.rootPath);
assert.deepEqual(entryError.span, Object.values(hir.assets)[0]!.span);
