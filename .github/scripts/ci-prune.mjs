import { execFileSync } from 'node:child_process';
const { REPO, RUN_HEAD, FAMILIES, NM_KEY, NATIVE_KEY, SUITES, ORACLE_KEYS } = process.env;
// One request per entry, about half a second each: a backlog is worked off over several runs.
const LIMIT = Number(process.env.PRUNE_LIMIT ?? 500);
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const live = gh(['api', 'repos/' + REPO + '/git/ref/heads/main', '--jq', '.object.sha']).trim();
if (live !== RUN_HEAD) process.exit(0);
const main = 'refs/heads/main';
const retired = [/(^|-)showcase-test-/, /^ci-test-timings-/, /(^|-)oracle-[0-9a-f]{64}$/];
const typeProject = /^types-([\w.-]+-(?:src|tests|fixtures))-[0-9a-f]{64}$/;
const families = Object.entries(JSON.parse(FAMILIES)).map(([family, pattern]) => [
  family,
  new RegExp(pattern),
]);
const oracleKeys = JSON.parse(ORACLE_KEYS || '[]');
if (!Array.isArray(oracleKeys) || oracleKeys.length === 0)
  throw new Error('Missing per-domain ORACLE_KEYS');
const currentKeys = [NM_KEY, NATIVE_KEY, ...oracleKeys];
const current = new Map();
for (const [family, pattern] of families) {
  const keys = currentKeys.filter((key) => key && pattern.test(key));
  if (keys.length !== 1) throw new Error('Missing or ambiguous current key for ' + family);
  current.set(family, keys[0]);
}
if (current.size !== currentKeys.length) throw new Error('Unexpected cache family count');
const entries = gh([
  'api',
  '--paginate',
  'repos/' + REPO + '/actions/caches?per_page=100',
  '--jq',
  '.actions_caches[]',
])
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const groups = new Map();
const typeGroups = new Map();
const doomed = [];
for (const entry of entries) {
  const family = families.find(([, pattern]) => pattern.test(entry.key))?.[0];
  const typeMatch = typeProject.exec(entry.key);
  if (entry.ref.startsWith('refs/pull/') || retired.some((pattern) => pattern.test(entry.key))) {
    doomed.push(entry);
  } else if (family) {
    if (!groups.has(family)) groups.set(family, []);
    groups.get(family).push(entry);
  } else if (typeMatch) {
    if (!typeGroups.has(typeMatch[1])) typeGroups.set(typeMatch[1], []);
    typeGroups.get(typeMatch[1]).push(entry);
  }
}
for (const [family] of families) {
  const group = groups.get(family) ?? [];
  const candidates = group.filter(
    (entry) => entry.ref === main && entry.key === current.get(family),
  );
  candidates.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  if (!candidates.length) {
    if (family === 'rust-dbg0-native' && SUITES === 'false') continue;
    throw new Error('Current main cache missing: ' + family);
  }
  doomed.push(...group.filter((entry) => entry.id !== candidates[0].id));
}
const recentCutoff = Date.now() - 24 * 60 * 60 * 1000;
for (const group of typeGroups.values()) {
  const mainEntries = group
    .filter((entry) => entry.ref === main)
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  const newestId = mainEntries[0]?.id;
  doomed.push(
    ...group.filter(
      (entry) =>
        entry.id !== newestId &&
        !(entry.ref === main && Date.parse(entry.last_accessed_at) >= recentCutoff),
    ),
  );
}
if (gh(['api', 'repos/' + REPO + '/git/ref/heads/main', '--jq', '.object.sha']).trim() !== RUN_HEAD)
  process.exit(0);
const removed = doomed.slice(0, LIMIT);
for (const entry of removed) {
  gh(['api', '-X', 'DELETE', 'repos/' + REPO + '/actions/caches/' + entry.id]);
  console.log('Deleted ' + entry.key + ' (' + entry.ref + ')');
}
const size = (list) => list.reduce((sum, entry) => sum + entry.size_in_bytes, 0) / 1024 ** 3;
const kept = entries.filter((entry) => !removed.includes(entry));
console.log(
  'Cache: ' +
    entries.length +
    ' entries ' +
    size(entries).toFixed(2) +
    ' GiB -> ' +
    kept.length +
    ' entries ' +
    size(kept).toFixed(2) +
    ' GiB, ' +
    (doomed.length - removed.length) +
    ' left for the next run',
);
