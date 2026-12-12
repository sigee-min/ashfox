import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';

const file = 'assets/worlds/cbd_boulevard.ashfox';
const readAsset = (logical: string): string | undefined => {
  const source = path.resolve(__dirname, '../../../../showcase', logical);
  return fs.existsSync(source) ? fs.readFileSync(source, 'utf8') : undefined;
};

export const loadCbdBoulevard = () => {
  const unit = parseWorldSource(readAsset(file)!, file);
  const { structures, trees } = resolveWorldStructures(unit, file, readAsset);
  return { unit, options: { structures, trees, file } };
};
