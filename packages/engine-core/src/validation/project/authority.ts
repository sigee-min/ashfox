import { PROJECT_DOCUMENT_SCHEMA_VERSION } from '@ashfox/internal-contracts';
import { isSurfacePixelDensity, type ProjectDocument } from '../../model';
import type { FindingSink } from '../contract';
import { isNonEmptyString } from '../shared/value';

const validateIdentity = (document: ProjectDocument, add: FindingSink): void => {
  for (const [path, value] of [
    ['id', document.id],
    ['name', document.name],
    ['revision', document.revision],
  ] as const)
    if (!isNonEmptyString(value))
      add({
        code: 'document.required_value',
        severity: 'error',
        message: `${path} must be a non-empty string.`,
        path,
      });
};

const validateSettings = (document: ProjectDocument, add: FindingSink): void => {
  const { width, height } = document.settings.textureResolution;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0)
    add({
      code: 'document.invalid_setting',
      severity: 'error',
      message: 'Texture resolution must use positive integer dimensions.',
      path: 'settings.textureResolution',
    });
  if (!isSurfacePixelDensity(document.settings.surfacePixelDensity))
    add({
      code: 'document.invalid_setting',
      severity: 'error',
      message: 'Surface pixel density must be 1, 2, 4, or 8.',
      path: 'settings.surfacePixelDensity',
    });
};

export const validateDocument = (document: ProjectDocument, add: FindingSink): void => {
  if (document.schemaVersion !== PROJECT_DOCUMENT_SCHEMA_VERSION)
    add({
      code: 'document.schema_version',
      severity: 'error',
      message: `Unsupported project schema version "${document.schemaVersion}".`,
      path: 'schemaVersion',
    });
  for (const { joint, motion } of document.states?.parts ?? []) {
    const node = document.scene.nodes[joint];
    if (node?.kind !== 'bone' || node.leaf !== motion)
      add({
        code: 'document.required_value',
        severity: 'error',
        path: 'states.parts',
        message: 'Invalid rigid target ' + joint,
      });
  }
  validateIdentity(document, add);
  validateSettings(document, add);
};
