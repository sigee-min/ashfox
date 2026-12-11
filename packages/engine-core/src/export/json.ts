import { canonicalJsonString } from '../canonicalJson';
import type { JsonExportFile, ExportFileRole } from './contract';

export const createCompactJsonExportFile = (
  role: ExportFileRole,
  path: string,
  data: unknown,
  contentType: JsonExportFile['contentType'] = 'application/json',
): JsonExportFile =>
  Object.freeze({
    kind: 'json',
    role,
    path,
    contentType,
    text: canonicalJsonString(data, { wireJson: true }),
  });

/** Primary files take their shape from a descriptor compatible with the JSON serializer. */
export const createCompactJsonPrimaryExportFile = (
  artifact: Readonly<{
    primaryKind: JsonExportFile['kind'];
    primaryRole: JsonExportFile['role'];
    primaryContentType: JsonExportFile['contentType'];
  }>,
  path: string,
  data: unknown,
): JsonExportFile =>
  createCompactJsonExportFile(artifact.primaryRole, path, data, artifact.primaryContentType);
