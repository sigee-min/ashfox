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
const glb = adaptProjectForExport(project.document, { target: 'glb', modelPath: 'target_preset' });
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
assert.throws(
  // @ts-expect-error Target validation rejects unknown profiles before preset resolution.
  () => validateExportTarget({ ...glb, formatProfile: unknown }, target),
  (error) =>
    error instanceof ProjectExportError &&
    error.findings[0]?.code === 'format.unsupported_data' &&
    error.findings[0].path === 'formatProfile.id',
);

const validated = validateExportTarget(glb, target);
assertValidatedExportTargetDocument(validated.document, 'glb');
assert.throws(
  () => validateExportTarget(glb, { ...target, profileId: 'minecraft.bedrock' }),
  (error) => {
    assert.ok(error instanceof ProjectExportError);
    assert.equal(error.message, target.errorMessage);
    assert.deepEqual(error.findings, validated.findings);
    return true;
  },
);
