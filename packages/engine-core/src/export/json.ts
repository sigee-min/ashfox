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
