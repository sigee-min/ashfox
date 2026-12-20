'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { compareText, readJson } = require('../shared');

const BASELINE_REL_PATH = 'scripts/config/quality-baseline.json';
const METRIC_KEYS = Object.freeze(['lines', 'cognitive', 'nesting']);
const CYCLE_CHANNELS = Object.freeze(['runtime', 'all']);
const RUNTIME_EDGE_RE = /^(.+) -> (.+)$/;
const ALL_EDGE_RE = /^(.+) -> (.+) \[(runtime|type)\]$/;

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const hasExactKeys = (obj, expected) => {
  const keys = Object.keys(obj).sort(compareText);
  const want = [...expected].sort(compareText);
  return keys.length === want.length && keys.every((key, index) => key === want[index]);
};

const isStrictlySortedUniqueStrings = (list) =>
  Array.isArray(list) &&
  list.every(
    (item, index) =>
      typeof item === 'string' &&
      item.length > 0 &&
      (index === 0 || compareText(list[index - 1], item) < 0),
  );

const limitsFromManifest = (manifest) => ({
  lines: manifest.quality.maxFunctionLines,
  cognitive: manifest.quality.complexity.maxCognitiveComplexity,
  nesting: manifest.quality.complexity.maxNestingDepth,
});

const parseEdge = (edge, channel) => {
  if (typeof edge !== 'string') return null;
  if (channel === 'runtime') {
    const match = RUNTIME_EDGE_RE.exec(edge);
    if (!match || / \[(?:runtime|type)\]$/.test(match[2])) return null;
    return { from: match[1], to: match[2], kind: 'runtime' };
  }
  const match = ALL_EDGE_RE.exec(edge);
  if (!match) return null;
  return { from: match[1], to: match[2], kind: match[3] };
};

const validateCycleComponent = (component, channel, seenMembers) => {
  if (!isPlainObject(component) || !hasExactKeys(component, ['members', 'edges'])) {
    throw new Error(`Invalid baseline cycle component in "${channel}"`);
  }
  const { members, edges } = component;
  if (!isStrictlySortedUniqueStrings(members) || members.length < 2) {
    throw new Error(`Invalid baseline cycle members in "${channel}"`);
  }
  if (!isStrictlySortedUniqueStrings(edges) || edges.length < 2) {
    throw new Error(`Invalid baseline cycle edges in "${channel}"`);
  }
  const memberSet = new Set(members);
  for (const member of members) {
    if (seenMembers.has(member)) {
      throw new Error(`Overlapping baseline cycle member "${member}" in "${channel}"`);
    }
    seenMembers.add(member);
  }
  const inDegree = new Set();
  const outDegree = new Set();
  const seenPairs = new Set();
  for (const edge of edges) {
    const parsed = parseEdge(edge, channel);
    if (!parsed || !memberSet.has(parsed.from) || !memberSet.has(parsed.to)) {
      throw new Error(`Invalid baseline cycle edge "${edge}" in "${channel}"`);
    }
    const pair = `${parsed.from} -> ${parsed.to}`;
    if (seenPairs.has(pair)) {
      throw new Error(`Duplicate baseline cycle edge "${pair}" in "${channel}"`);
    }
    seenPairs.add(pair);
    outDegree.add(parsed.from);
    inDegree.add(parsed.to);
  }
  for (const member of members) {
    if (!inDegree.has(member) || !outDegree.has(member)) {
      throw new Error(`Non-cyclic baseline member "${member}" in "${channel}"`);
    }
  }
};

const validateFunctionMetrics = (metrics, limits) => {
  if (!isPlainObject(metrics)) {
    throw new Error('Invalid baseline functionMetrics: expected object');
  }
  for (const [key, entry] of Object.entries(metrics)) {
    if (!key || !isPlainObject(entry)) {
      throw new Error(`Invalid baseline entry for "${key}"`);
    }
    const keys = Object.keys(entry);
    if (keys.length === 0) {
      throw new Error(`Empty baseline entry for "${key}"`);
    }
    for (const metric of keys) {
      if (!METRIC_KEYS.includes(metric)) {
        throw new Error(`Unknown baseline metric "${metric}" for "${key}"`);
      }
      const value = entry[metric];
      if (!Number.isSafeInteger(value) || value <= limits[metric]) {
        throw new Error(
          `Invalid baseline ceiling ${key}.${metric}=${String(value)} (must be integer > ${limits[metric]})`,
        );
      }
    }
  }
};

const validateBaseline = (value, limits) => {
  if (!isPlainObject(value) || !hasExactKeys(value, ['version', 'functionMetrics', 'cycles'])) {
    throw new Error(`Invalid ${BASELINE_REL_PATH}: unexpected schema`);
  }
  if (value.version !== 1) {
    throw new Error(`Invalid ${BASELINE_REL_PATH}: unsupported version ${String(value.version)}`);
  }
  validateFunctionMetrics(value.functionMetrics, limits);
  if (!isPlainObject(value.cycles) || !hasExactKeys(value.cycles, CYCLE_CHANNELS)) {
    throw new Error(`Invalid ${BASELINE_REL_PATH}: cycles must define runtime and all`);
  }
  for (const channel of CYCLE_CHANNELS) {
    const list = value.cycles[channel];
    if (!Array.isArray(list)) {
      throw new Error(`Invalid ${BASELINE_REL_PATH}: cycles.${channel} must be an array`);
    }
    const seenMembers = new Set();
    for (const component of list) validateCycleComponent(component, channel, seenMembers);
  }
  return value;
};

const readBaseline = (repoRoot, limits, baselinePath) => {
  const filePath = baselinePath
    ? path.resolve(baselinePath)
    : path.join(repoRoot, BASELINE_REL_PATH);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing quality baseline file: ${filePath}`);
  }
  let parsed;
  try {
    parsed = readJson(filePath);
  } catch (error) {
    throw new Error(`Malformed quality baseline file ${filePath}: ${error.message}`);
  }
  return validateBaseline(parsed, limits);
};

const gitExec = (repoRoot, args) =>
  execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const gitRefExists = (repoRoot, ref) => {
  try {
    gitExec(repoRoot, ['rev-parse', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
};

const gitFileExistsAt = (repoRoot, ref, relPath) => {
  try {
    gitExec(repoRoot, ['cat-file', '-e', `${ref}:${relPath}`]);
    return true;
  } catch {
    return false;
  }
};

const resolveBaseRef = (repoRoot, explicitBase) => {
  if (explicitBase) return explicitBase;
  const candidates = [];
  if (process.env.GITHUB_BASE_REF) candidates.push(`origin/${process.env.GITHUB_BASE_REF}`);
  candidates.push('origin/main');
  return candidates.find((ref) => gitRefExists(repoRoot, ref)) ?? null;
};

const readBaseBaseline = (repoRoot, limits, explicitBase) => {
  const ref = resolveBaseRef(repoRoot, explicitBase);
  if (!ref) return null;
  if (!gitRefExists(repoRoot, ref)) {
    throw new Error(`Quality baseline base ref not found: ${ref}`);
  }
  if (!gitFileExistsAt(repoRoot, ref, BASELINE_REL_PATH)) {
    if (explicitBase) {
      throw new Error(`Quality baseline missing at base ref ${ref}:${BASELINE_REL_PATH}`);
    }
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(gitExec(repoRoot, ['show', `${ref}:${BASELINE_REL_PATH}`]));
  } catch (error) {
    throw new Error(`Malformed quality baseline at ${ref}:${BASELINE_REL_PATH}: ${error.message}`);
  }
  return validateBaseline(parsed, limits);
};

const compareMetricsToBaseline = ({ metrics, baseline, metricNames, limits }) => {
  const violations = [];
  const byKey = new Map(metrics.map((metric) => [metric.key, metric]));
  for (const metric of metrics) {
    const entry = baseline.functionMetrics[metric.key];
    for (const name of metricNames) {
      const value = metric[name];
      if (value <= limits[name]) continue;
      const ceiling = entry?.[name];
      if (ceiling === undefined) {
        violations.push(`${metric.key}: ${name} ${value} exceeds the limit (${limits[name]})`);
      } else if (value > ceiling) {
        violations.push(`${metric.key}: ${name} ${value} exceeds baseline ceiling (${ceiling})`);
      }
    }
  }
  for (const [key, entry] of Object.entries(baseline.functionMetrics)) {
    const measured = byKey.get(key);
    for (const name of metricNames) {
      if (entry[name] === undefined) continue;
      if (!measured) {
        violations.push(
          `stale baseline ${key} (${name} ${entry[name]}): symbol removed or renamed; tighten ${BASELINE_REL_PATH}`,
        );
      } else if (measured[name] < entry[name]) {
        violations.push(
          `stale baseline ${key} (${name} dropped ${entry[name]} -> ${measured[name]}); tighten ${BASELINE_REL_PATH}`,
        );
      }
    }
  }
  return violations.sort(compareText);
};

const isSubset = (subset, superset) => {
  for (const item of subset) {
    if (!superset.has(item)) return false;
  }
  return true;
};

const compareCyclesToBaseline = ({ cycles, baseline }) => {
  const violations = [];
  for (const channel of CYCLE_CHANNELS) {
    const currentList = cycles[channel] ?? [];
    const baseList = baseline.cycles[channel];
    const baseComponents = baseList.map((component) => new Set(component.members));
    const baseEdges = new Set(baseList.flatMap((component) => component.edges));
    const currentMembers = new Set();
    const currentEdges = new Set();

    for (const component of currentList) {
      const memberSet = new Set(component.members);
      for (const member of memberSet) currentMembers.add(member);
      if (!baseComponents.some((baseSet) => isSubset(memberSet, baseSet))) {
        violations.push(
          `new or expanded ${channel} cycle component: ${component.members.join(', ')}`,
        );
      }
      for (const edge of component.edges) {
        currentEdges.add(edge);
        if (!baseEdges.has(edge)) {
          violations.push(`new ${channel} cycle edge: ${edge}`);
        }
      }
    }

    for (const component of baseList) {
      for (const member of component.members) {
        if (!currentMembers.has(member)) {
          violations.push(
            `stale baseline ${channel} cycle member ${member}; tighten ${BASELINE_REL_PATH}`,
          );
        }
      }
      for (const edge of component.edges) {
        if (!currentEdges.has(edge)) {
          violations.push(
            `stale baseline ${channel} cycle edge ${edge}; tighten ${BASELINE_REL_PATH}`,
          );
        }
      }
    }
  }
  return violations.sort(compareText);
};

const baselineRegressionViolations = (baseBaseline, currentBaseline) => {
  if (!baseBaseline) return [];
  const violations = [];
  for (const [key, entry] of Object.entries(currentBaseline.functionMetrics)) {
    const baseEntry = baseBaseline.functionMetrics[key];
    if (!baseEntry) {
      violations.push(`baseline regression: new debt symbol added (${key})`);
      continue;
    }
    for (const [metric, ceiling] of Object.entries(entry)) {
      if (baseEntry[metric] === undefined) {
        violations.push(`baseline regression: new debt metric added (${key}.${metric}=${ceiling})`);
      } else if (ceiling > baseEntry[metric]) {
        violations.push(
          `baseline regression: ceiling raised (${key}.${metric}: ${baseEntry[metric]} -> ${ceiling})`,
        );
      }
    }
  }
  for (const channel of CYCLE_CHANNELS) {
    const baseComponents = baseBaseline.cycles[channel].map((c) => new Set(c.members));
    const baseEdgeKinds = new Map();
    for (const component of baseBaseline.cycles[channel]) {
      for (const edge of component.edges) {
        const parsed = parseEdge(edge, channel);
        baseEdgeKinds.set(`${parsed.from} -> ${parsed.to}`, parsed.kind);
      }
    }
    for (const component of currentBaseline.cycles[channel]) {
      const memberSet = new Set(component.members);
      if (!baseComponents.some((baseSet) => isSubset(memberSet, baseSet))) {
        violations.push(
          `baseline regression: new or expanded ${channel} cycle component (${component.members.join(', ')})`,
        );
      }
      for (const edge of component.edges) {
        const parsed = parseEdge(edge, channel);
        const pair = `${parsed.from} -> ${parsed.to}`;
        const baseKind = baseEdgeKinds.get(pair);
        if (!baseKind) {
          violations.push(`baseline regression: new ${channel} cycle edge (${edge})`);
        } else if (baseKind === 'type' && parsed.kind === 'runtime') {
          violations.push(
            `baseline regression: ${channel} cycle edge promoted type -> runtime (${pair})`,
          );
        }
      }
    }
  }
  return violations.sort(compareText);
};

const parseGateArgs = (argv) => {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--baseline' || arg === '--base') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      options[arg === '--baseline' ? 'baselinePath' : 'baseRef'] = value;
      index += 1;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return options;
};

module.exports = Object.freeze({
  baselineRegressionViolations,
  compareCyclesToBaseline,
  compareMetricsToBaseline,
  limitsFromManifest,
  parseGateArgs,
  readBaseBaseline,
  readBaseline,
  validateBaseline,
});
