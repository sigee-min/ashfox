import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { readFileSync } from 'node:fs';

// JSON.parse silently keeps only the last assignment of a duplicated oracle.
export const uniqueAssignments = (text) => {
  const scopes = [];
  for (const [token, string, colon] of text.matchAll(/[{}]|("(?:[^"\\]|\\.)*")(\s*:)?/g)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else if (colon) {
      const name = JSON.parse(string);
      if (scopes.at(-1).has(name)) throw new Error('Duplicate tier assignment: ' + name);
      scopes.at(-1).add(name);
    }
  }
};
uniqueAssignments(readFileSync(new URL('../config/ci-tiers.json', import.meta.url), 'utf8'));

export const requirements = ({ engine, cli, capture }) => {
  const uses = (tool, ids) => ids.some((id) => tiers.tools[tool].includes(id));
  return {
    native: uses('native', engine),
    chrome: capture.length > 0 || uses('chrome', [...engine, ...cli]),
    cli: uses('cli', [...engine, ...cli, ...capture]),
  };
};

export const isStandard = (id) => !Object.hasOwn(tiers.nightly, id);
export const isHeavy = (id) => tiers.heavy.includes(id);
export const tierOf = (event) =>
  ['schedule', 'workflow_dispatch'].includes(event) ? 'nightly' : 'standard';

const isUnique = (ids) => Array.isArray(ids) && new Set(ids).size === ids.length;

/** Refuses every tier entry which does not name discovered units of the index. */
export const assertTiers = (index, { nightly, heavy, tools, weights } = tiers) => {
  for (const [source, contracts] of Object.entries(nightly)) {
    if (!index.has(source) || !isUnique(contracts) || !contracts.length)
      throw new Error('Missing scale case or contract: ' + source);
    for (const contract of contracts)
      if (!index.has(contract) || Object.hasOwn(nightly, contract))
        throw new Error('Missing standard contract: ' + contract);
  }
  if (!isUnique(heavy) || heavy.some((id) => index.get(id)?.kind !== 'engine'))
    throw new Error('Invalid heavy engine units');
  for (const [name, ids] of Object.entries(tools))
    if (!isUnique(ids) || ids.some((id) => !index.has(id)))
      throw new Error('Invalid tool consumers: ' + name);
  if (!weights || typeof weights !== 'object' || Array.isArray(weights))
    throw new Error('Invalid shard weights');
  for (const [id, value] of Object.entries(weights))
    if (!index.has(id) || !Number.isFinite(value) || value <= 0)
      throw new Error('Invalid shard weight: ' + id);
};
