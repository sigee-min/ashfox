import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from './world';

// Shared by the civil world units (worldcivil, worldcivil2).
const HOUSE_ROLES = { thatch_cottage: 'dwelling', timber_house: 'row_house' } as const;

export const compileAndAudit = (src: string, name: string) => {
  const prod = compileTestWorld(parseWorldSource(src, name), {}, HOUSE_ROLES);
  const audit = evaluateWorldAudit(prod);
  const failed = audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `${name} failed hard gates: ${JSON.stringify(failed)}`);
  return prod;
};
