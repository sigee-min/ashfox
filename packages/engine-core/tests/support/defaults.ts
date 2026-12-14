import { loadStdLibsCached } from './stdlibs';
import { createRecordScope } from '../../src/project/stdlib/records';
import { presetLabel } from '../../src/compiler/presetDesignName';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { INDEX_PATH, standardSpecifier } from '../../src/project/stdlib/defaults';
export { INDEX_PATH };
export { STD_INDEX } from '../../src/project/stdlib/resolve';
export const INDEX_SOURCE = readFileSync(
  resolve(__dirname, '../../../..', 'packages', INDEX_PATH),
  'utf8',
);
const fromIndex = (alias: string) => standardSpecifier(() => INDEX_SOURCE, alias);
export const cameraSpec = fromIndex('camera');
export const lookSpec = fromIndex('look');
export const ambientSpec = fromIndex('ambient');
export const ambienceSpec = fromIndex('ambience');
export const waterSpec = fromIndex('water');

function labels(spec: string, schema: 'look_preset' | 'water_preset' | 'camera_preset') {
  const file = virtualLibraryLogicalPath(spec);
  const scope = createRecordScope([file], () => loadStdLibsCached().get(spec));
  return scope.records.all(schema).map((entry) => presetLabel(entry.id));
}
export const cameraPresets = labels(cameraSpec, 'camera_preset');
export const waterPresets = labels(waterSpec, 'water_preset');
export const lookPresets = labels(lookSpec, 'look_preset');
