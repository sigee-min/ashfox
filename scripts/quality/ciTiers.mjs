import pairs from '../config/ci-nightly.json' with { type: 'json' };

const id = (unit) => (unit.kind === 'capture' ? '#' + unit.id : unit.id);
const key = (unit) => unit.kind + ':' + unit.id;

export const isStandard = (file) => !Object.hasOwn(pairs, file);
export const tierOf = (event) =>
  ['schedule', 'workflow_dispatch'].includes(event) ? 'nightly' : 'standard';

// Discovery plus the checked-in seed table is the inventory. A new file needs a
// seed before it can run. Only explicitly paired scale cases can leave standard.
export const tierInventory = (units, nightly, mapping = pairs) => {
  const byId = new Map(units.map((unit) => [id(unit), unit]));
  if (byId.size !== units.length) throw new Error('Duplicate discovered unit');
  for (const [source, targets] of Object.entries(mapping)) {
    if (!byId.has(source) || !targets.length)
      throw new Error('Missing scale case or contract: ' + source);
    for (const target of targets) {
      if (!byId.has(target) || Object.hasOwn(mapping, target))
        throw new Error('Missing standard contract: ' + target);
    }
  }
  const standard = units.filter((unit) => !Object.hasOwn(mapping, id(unit)));
  const selected = nightly ? units : standard;
  const project = (selection) => {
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
  return {
    selected,
    project,
    nightlyOnly: units
      .filter((unit) => !standard.includes(unit))
      .map(key)
      .sort(),
  };
};
