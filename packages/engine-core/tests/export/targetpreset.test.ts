import assert from 'node:assert/strict';

import { adaptProjectForExport } from '../../src/export/adapter';
import { exportPresetForProfile } from '../../src/export/compatibility/target';
import { ProjectExportError } from '../../src/export/contract';
import {
  assertValidatedExportTargetDocument,
  validateExportTarget,
} from '../../src/export/pipeline/validate';
import { exportProject } from './fixture';

const project = exportProject(undefined, 'target-preset');
const adapter = { target: 'glb', modelPath: 'target_preset' } as const;
const glb = adaptProjectForExport(project.document, adapter);
const target = { profileId: 'gltf.2', errorMessage: 'Invalid target.' } as const;
const unknown = { ...glb.formatProfile, id: 'unregistered' };

assert.throws(
  // @ts-expect-error Exercise the runtime boundary with an unregistered profile.
  () => exportPresetForProfile(unknown),
  {
    name: 'ExportTargetContractError',
    code: 'export.target_contract_invalid',
    path: 'formatProfile.id',
  },
);
for (const input of [
  glb,
  Object.defineProperty({ ...project.document }, 'formatProfile', { value: glb.formatProfile }),
  { ...glb, formatProfile: unknown },
  { ...project.document, deliveryAdaptation: undefined },
  {
    ...project.document,
    textures: Object.fromEntries(
      Object.entries(project.document.textures).map(([id, t]) => [
        id,
        { ...t, minecraft: undefined },
      ]),
    ),
  },
]) {
  assert.throws(() => validateExportTarget(input, adapter, target), /canonical project/);
  assert.throws(() => adaptProjectForExport(input, adapter), /canonical project/);
}
const { validation: validated } = validateExportTarget(project.document, adapter, target);
assertValidatedExportTargetDocument(validated.document, 'glb');
assert.throws(
  () =>
    validateExportTarget(project.document, adapter, { ...target, profileId: 'minecraft.bedrock' }),
  (error) => {
    assert.ok(error instanceof ProjectExportError);
    assert.equal(error.message, target.errorMessage);
    assert.deepEqual(error.findings, validated.findings);
    return true;
  },
);
