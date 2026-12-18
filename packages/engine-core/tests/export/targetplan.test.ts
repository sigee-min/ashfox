import assert from 'node:assert/strict';
import { EXPORT_TARGET_DEFINITIONS, type ExportPreset } from '../../src/model/exportFormat';
import { compileProjectBundleResolved } from '../../src/export/compile';
import { ProjectExportError } from '../../src/export/contract';
import {
  EXPORT_TARGET_BINDINGS,
  requiredJavaResourcePackFormat,
  resolveExportTargetPlan,
} from '../../src/export/targetPlan';
import { exportProject, resolveCanonicalTextures } from './fixture';

const presets = EXPORT_TARGET_DEFINITIONS.map((d) => d.target);
assert.equal(new Set(presets).size, EXPORT_TARGET_DEFINITIONS.length);
assert.equal(
  new Set(EXPORT_TARGET_DEFINITIONS.map((d) => d.profile.id)).size,
  EXPORT_TARGET_DEFINITIONS.length,
);
assert.deepEqual(Object.keys(EXPORT_TARGET_BINDINGS).sort(), [...presets].sort());
for (const def of EXPORT_TARGET_DEFINITIONS) {
  const b = EXPORT_TARGET_BINDINGS[def.target];
  assert.equal(b.definition, def);
  assert.equal(b.target.id, def.profile.id);
  assert.equal(b.artifact, def.artifact);
  assert.deepEqual(
    requiredJavaResourcePackFormat(def.target),
    'resourcePackFormat' in def.profile ? [def.profile.resourcePackFormat, 0] : null,
  );
}

const project = exportProject();
for (const bad of ['unknown', '__proto__', 'constructor', '']) {
  assert.throws(
    () =>
      resolveExportTargetPlan(
        project.document,
        { target: bad as ExportPreset, modelPath: 'wolf' } as never,
        project.build,
      ),
    TypeError,
  );
  assert.equal(requiredJavaResourcePackFormat(bad as ExportPreset), null);
}
assert.throws(
  () =>
    resolveExportTargetPlan(
      project.document,
      { target: 'java_block', namespace: 'demo', modelPath: 'wolf' },
      project.build,
      { expectedTarget: 'glb' },
    ),
  ProjectExportError,
);
assert.throws(
  () =>
    resolveExportTargetPlan(
      { ...project.document, formatProfile: EXPORT_TARGET_DEFINITIONS[0].profile } as never,
      { target: 'glb', modelPath: 'wolf' },
      project.build,
    ),
  TypeError,
);

const run = async () => {
  const opts = { resolveBlob: resolveCanonicalTextures(project.document) };
  await assert.rejects(
    () =>
      compileProjectBundleResolved(
        { ...project, document: structuredClone(project.document) },
        { target: 'glb', modelPath: 'wolf' },
        opts,
      ),
    TypeError,
  );
  for (const adapter of [
    { target: 'glb' as const, modelPath: 'wolf' },
    { target: 'bedrock' as const, namespace: 'demo', modelPath: 'wolf' },
    { target: 'geckolib5' as const, namespace: 'demo', modelPath: 'wolf' },
  ]) {
    const bundle = await compileProjectBundleResolved(project, adapter, opts);
    assert.deepEqual(bundle.target, EXPORT_TARGET_BINDINGS[adapter.target].target);
    assert.equal(bundle.rootPath, EXPORT_TARGET_BINDINGS[adapter.target].artifact.rootPath);
  }
  console.log('export target plan schema and rejection contract ok');
};
globalThis.__ashfoxEngineTestPromises?.push(run());
