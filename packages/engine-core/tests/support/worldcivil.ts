import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { parseWorldSource } from '../../src/project/world';
import { shelter, compileTestWorld } from './world';

// Shared by the civil world units (worldcivil, metrogrid).
export const houses = {
  'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 8, 8, 8, 'dwelling'),
  'structures/timber_house.ashfox': shelter('timber_house', 8, 8, 8, 'row_house'),
};

export const compileAndAudit = (src: string, name: string) => {
  const prod = compileTestWorld(parseWorldSource(src, name), houses);
  const audit = evaluateWorldAudit(prod);
  const failed = audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `${name} failed hard gates: ${JSON.stringify(failed)}`);
  return prod;
};
