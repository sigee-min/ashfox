import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// JSON.parse silently keeps only the last assignment of a duplicated oracle.
export const uniqueAssignments = (text) => {
  const file = ts.parseJsonText('ci-tiers.json', text);
  const inspect = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const names = new Set();
      for (const { name } of node.properties) {
        if (names.has(name.text)) throw new Error('Duplicate tier assignment: ' + name.text);
        names.add(name.text);
      }
    }
    ts.forEachChild(node, inspect);
  };
  inspect(file);
};
uniqueAssignments(readFileSync(new URL('../config/ci-tiers.json', import.meta.url), 'utf8'));
const consumers = Object.fromEntries(
  Object.entries(tiers.tools).map(([name, ids]) => [name, new Set(ids)]),
);
export const requirements = ({ engine, cli, capture }) => ({
  native: engine.some((file) => consumers.native.has(file)),
  chrome:
    engine.some((file) => consumers.chrome.has(file)) ||
    cli.some((file) => consumers.chrome.has(file)) ||
    capture.some((group) => !consumers.headless.has('#' + group)),
  cli:
    cli.some((file) => !consumers.withoutCli.has(file)) ||
    capture.some((group) => consumers.cli.has('#' + group)),
});
const pairs = tiers.nightly;
const id = (unit) => (unit.kind === 'capture' ? '#' + unit.id : unit.id);
const key = (unit) => unit.kind + ':' + unit.id;

export const isStandard = (file) => !Object.hasOwn(pairs, file);
export const tierOf = (event) =>
  ['schedule', 'workflow_dispatch'].includes(event) ? 'nightly' : 'standard';

const validatePairs = (mapping, byId) => {
  for (const [source, targets] of Object.entries(mapping)) {
    if (
      !byId.has(source) ||
      !Array.isArray(targets) ||
      !targets.length ||
      new Set(targets).size !== targets.length
    )
      throw new Error('Missing scale case or contract: ' + source);
    for (const target of targets) {
      if (!byId.has(target) || Object.hasOwn(mapping, target))
        throw new Error('Missing standard contract: ' + target);
    }
  }
};
export const tierInventory = (units, nightly, mapping = pairs) => {
  const byId = new Map(units.map((unit) => [id(unit), unit]));
  if (byId.size !== units.length) throw new Error('Duplicate discovered unit');
  validatePairs(mapping, byId);
  if (mapping === pairs)
    for (const [name, ids] of Object.entries(tiers.tools)) {
      if (ids.length !== consumers[name].size || ids.some((id) => !byId.has(id)))
        throw new Error('Invalid tool consumers: ' + name);
    }
  const standard = units.filter((unit) => !Object.hasOwn(mapping, id(unit)));
  const selected = nightly ? units : standard;
  return {
    selected,

    nightlyOnly: units
      .filter((unit) => Object.hasOwn(mapping, id(unit)))
      .map(key)
      .sort(),
  };
};
