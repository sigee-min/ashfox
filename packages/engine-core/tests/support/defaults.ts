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
