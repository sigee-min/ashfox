import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_PATH = '.github/workflows/ci.yml';
const ACTION_PATH = '.github/actions/setup-workspace/action.yml';

/** Jobs allowed a write-capable token: prepare (label reset, before checkout) and quality. */
const WRITE_JOBS = Object.freeze(['prepare', 'quality']);
const MAIN_PUSH = /env\.CI_ON_MAIN_PUSH == 'true'/;

/** Retired cache families nothing restores any more; pruning deletes every entry. */
const RETIRED_KEYS = Object.freeze([/(^|-)showcase-test-/, /^ci-test-timings-(?!v2-)/]);

/** `{ id, text }` per job of a workflow, in file order. */
export const jobBlocks = (workflow) => {
  const body = workflow.slice(workflow.search(/^jobs:\n/m));
  const headers = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];
  return headers.map((header, index) => ({
    id: header[1],
    text: body.slice(header.index, headers[index + 1]?.index ?? body.length),
  }));
};

/** Step texts of one job (`indent` 6) or of a composite action (`indent` 4). */
const stepBlocks = (text, indent) => {
  const marker = new RegExp(`^ {${indent}}- `, 'gm');
  const starts = [...text.matchAll(marker)].map((match) => match.index);
  return starts.map((start, index) => text.slice(start, starts[index + 1] ?? text.length));
};

const stepIf = (step) => {
  const match = /^ *-? *if: (>-\n(?: {8,}.*\n)+|.*)/m.exec(step);
  return match ? match[1] : '';
};

const keyOf = (step) => /^\s+key: (.+)$/m.exec(step)?.[1].trim() ?? '';

/** A key template's family: its literal segments, e.g. `node-oracle` or `ci-test-timings-v2`. */
export const cacheFamily = (template) =>
  template
    .replace(/\$\{\{[^}]*\}\}/g, '-')
    .split('-')
    .filter(Boolean)
    .join('-');

const familyPattern = (template) =>
  new RegExp(
    `^${template
      .split(/\$\{\{[^}]*\}\}/)
      .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.+?')}$`,
  );

/** The key template a save step writes, resolving `steps.<id>.outputs.cache-primary-key`. */
const saveTemplate = (step, steps) => {
  const key = keyOf(step);
  const ref = /steps\.([A-Za-z0-9_-]+)\.outputs\.cache-primary-key/.exec(key);
  if (!ref) return key;
  const restore = steps.find((candidate) => new RegExp(`^\\s+id: ${ref[1]}$`, 'm').test(candidate));
  if (!restore) throw new Error(`${WORKFLOW_PATH}: cache save reads unknown step ${ref[1]}`);
  return keyOf(restore);
};

const assertPermissions = (workflow, jobs) => {
  const head = workflow.slice(0, workflow.search(/^jobs:\n/m));
  if (/: write\b/.test(head)) throw new Error(`${WORKFLOW_PATH}: workflow-level write permission`);
  if (/continue-on-error/.test(workflow)) throw new Error(`${WORKFLOW_PATH}: continue-on-error`);
  for (const { id, text } of jobs) {
    const writes = /^ {6}(pull-requests|contents|actions): write$/m.test(text);
    const token = /github\.token|secrets\./.test(text);
    if ((writes || token) && !WRITE_JOBS.includes(id)) {
      throw new Error(`${WORKFLOW_PATH}: ${id} must hold no write permission or token`);
    }
  }
};

/** prepare: the token reaches only its first step, which runs before checkout. */
const assertPrepareToken = (prepare) => {
  const steps = stepBlocks(prepare.text, 6);
  const holders = steps.filter((step) => /github\.token/.test(step));
  if (holders.length !== 1 || steps[0] !== holders[0] || /^\s+uses:/m.test(steps[0])) {
    throw new Error(`${WORKFLOW_PATH}: prepare's token must live only in its first run step`);
  }
  for (const step of steps.filter((candidate) => /uses: actions\/checkout@/.test(candidate))) {
    if (!/persist-credentials: false/.test(step)) {
      throw new Error(`${WORKFLOW_PATH}: prepare checkout must set persist-credentials: false`);
    }
  }
};

/** quality never runs PR code: every checkout in it is gated to a push to main. */
const assertQualityCheckout = (quality) => {
  for (const step of stepBlocks(quality.text, 6)) {
    if (/uses: actions\/checkout@/.test(step) && !MAIN_PUSH.test(stepIf(step))) {
      throw new Error(`${WORKFLOW_PATH}: quality checks out code off a main push`);
    }
  }
};

/** `{ family: template }` of every cache save, asserting the single write switch per saver. */
const cacheSavers = (jobs, action) => {
  const savers = [];
  for (const { id, text } of jobs) {
    const steps = stepBlocks(text, 6);
    for (const step of steps) {
      if (/uses: actions\/cache\/save@/.test(step)) {
        if (!MAIN_PUSH.test(stepIf(step))) {
          throw new Error(`${WORKFLOW_PATH}: ${id} saves a cache off CI_ON_MAIN_PUSH`);
        }
        savers.push(saveTemplate(step, steps));
      }
      if (/uses: \.\/\.github\/actions\/setup-workspace/.test(step) && /save-cache:/.test(step)) {
        if (!/save-cache: \$\{\{ env\.CI_ON_MAIN_PUSH \}\}/.test(step)) {
          throw new Error(`${WORKFLOW_PATH}: ${id} passes save-cache other than CI_ON_MAIN_PUSH`);
        }
        savers.push(...actionSavers(action));
      }
    }
  }
  return savers;
};

const actionSavers = (action) => {
  const steps = stepBlocks(action, 4);
  return steps
    .filter((step) => /uses: actions\/cache\/save@/.test(step))
    .map((step) => {
      const condition = stepIf(step);
      if (!/inputs\.save-cache == 'true'/.test(condition) || /github\./.test(condition)) {
        throw new Error(`${ACTION_PATH}: save must be gated by the save-cache input alone`);
      }
      return saveTemplate(step, steps);
    });
};

/**
 * Live cache families of ci.yml and the setup-workspace action: every `key:` template, each
 * with exactly one saver gated by `CI_ON_MAIN_PUSH`. Returns `{ family: pattern }`.
 */
const liveCacheFamilies = (workflow, action) => {
  const jobs = jobBlocks(workflow);
  const savers = cacheSavers(jobs, action).map(cacheFamily);
  const templates = [...`${workflow}\n${action}`.matchAll(/^\s+key: (.+)$/gm)]
    .map((match) => match[1].trim())
    .filter((key) => !/cache-primary-key/.test(key));
  const families = new Map(templates.map((key) => [cacheFamily(key), familyPattern(key)]));
  for (const family of families.keys()) {
    const count = savers.filter((saver) => saver === family).length;
    if (count !== 1) {
      throw new Error(`${WORKFLOW_PATH}: cache family ${family} has ${count} savers; expected 1`);
    }
  }
  return Object.fromEntries(families);
};

const readAction = () => readFileSync(path.join(ROOT, ACTION_PATH), 'utf8');

/** The ci.yml guard (#641): token reach, write permissions, quality checkout, cache writes. */
export const assertWorkflowGuards = (workflow, action = readAction()) => {
  const jobs = jobBlocks(workflow);
  const job = (id) => {
    const found = jobs.find((candidate) => candidate.id === id);
    if (!found) throw new Error(`${WORKFLOW_PATH}: missing job ${id}`);
    return found;
  };
  assertPermissions(workflow, jobs);
  assertPrepareToken(job('prepare'));
  assertQualityCheckout(job('quality'));
  return liveCacheFamilies(workflow, action);
};

const newestFirst = (left, right) =>
  right.last_accessed_at.localeCompare(left.last_accessed_at) || right.id - left.id;

/**
 * Cache entries to delete on a main push: every `refs/pull/*` entry, every retired family, and
 * all but the most recently used entry of each live family. Unknown keys (other workflows'
 * setup-node caches) are kept.
 */
export const planCachePrune = (entries, families) => {
  const doomed = [];
  const live = new Map();
  for (const entry of entries) {
    const family = Object.keys(families).find((name) => families[name].test(entry.key));
    if (entry.ref.startsWith('refs/pull/') || RETIRED_KEYS.some((key) => key.test(entry.key))) {
      doomed.push(entry);
    } else if (family) {
      live.set(family, [...(live.get(family) ?? []), entry]);
    }
  }
  for (const group of live.values()) doomed.push(...group.sort(newestFirst).slice(1));
  return doomed;
};

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const prune = () => {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY is required to prune caches');
  const workflow = readFileSync(path.join(ROOT, WORKFLOW_PATH), 'utf8');
  const families = assertWorkflowGuards(workflow);
  const entries = gh([
    'api',
    '--paginate',
    `repos/${repo}/actions/caches?per_page=100`,
    '--jq',
    '.actions_caches[]',
  ])
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const doomed = planCachePrune(entries, families);
  for (const entry of doomed) {
    gh(['api', '-X', 'DELETE', `repos/${repo}/actions/caches/${entry.id}`]);
    console.log(`Deleted ${entry.key} (${entry.ref})`);
  }
  const size = (list) => list.reduce((sum, entry) => sum + entry.size_in_bytes, 0) / 1024 ** 3;
  const kept = entries.filter((entry) => !doomed.includes(entry));
  console.log(
    `Cache: ${entries.length} entries ${size(entries).toFixed(2)} GiB -> ` +
      `${kept.length} entries ${size(kept).toFixed(2)} GiB`,
  );
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  if (process.argv[2] !== 'prune') throw new Error('Usage: ciWorkflow.mjs prune');
  prune();
}
