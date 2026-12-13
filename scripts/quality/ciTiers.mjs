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
    capture.some((group) => consumers.chrome.has('#' + group)),
  cli:
    cli.some((file) => consumers.cli.has(file)) ||
    capture.some((group) => consumers.cli.has('#' + group)),
});
const pairs = tiers.nightly;
const registered = new Set(tiers.standard);
export const checkInventory = (units, standard, mapping) => {
  const seen = new Set();
  for (const name of [...standard, ...Object.keys(mapping)]) {
    if (seen.has(name)) throw new Error('Duplicate tier classification: ' + name);
    seen.add(name);
  }
  for (const unit of units) {
    if (!seen.delete(id(unit))) throw new Error('Unclassified test: ' + id(unit));
  }
  if (seen.size) throw new Error('Stale tier classification: ' + [...seen].join(', '));
};

const id = (unit) => (unit.kind === 'capture' ? '#' + unit.id : unit.id);
const key = (unit) => unit.kind + ':' + unit.id;

export const isStandard = (file) => registered.has(file);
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
const projectUnits = (selected, nightly, mapping, byId, selection) => {
  const reasons = new Map();
  for (const unit of selection.selectedUnits) {
    const targets = nightly ? undefined : mapping[id(unit)];
    if (!targets) reasons.set(key(unit), selection.reasons[key(unit)]);
    else
      for (const target of targets) {
        const name = key(byId.get(target));
        if (!reasons.has(name)) reasons.set(name, 'standard contract for ' + key(unit));
      }
  }
  return {
    ...selection,
    selectedUnits: selected.filter((unit) => reasons.has(key(unit))),
    reasons: Object.fromEntries(reasons),
  };
};
// Discovery plus the checked-in seed table is the inventory. A new file needs a
// seed before it can run. Only explicitly paired scale cases can leave standard.
export const tierInventory = (units, nightly, mapping = pairs) => {
  if (mapping === pairs) checkInventory(units, tiers.standard, mapping);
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
  const project = (selection) => projectUnits(selected, nightly, mapping, byId, selection);
  return {
    selected,
    project,
    nightlyOnly: units
      .filter((unit) => Object.hasOwn(mapping, id(unit)))
      .map(key)
      .sort(),
  };
};
