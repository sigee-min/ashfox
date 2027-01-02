import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_PATH = '.github/workflows/ci.yml';
const ACTION_PATH = '.github/actions/setup-workspace/action.yml';

/** No checkout. Only live main may fetch its SHA-pinned cache controller. */
const WRITE_JOBS = Object.freeze(['quality']);
const CONTROL_ACTIONS = /^actions\/setup-node@/;
const MAIN_PUSH = /env\.CI_ON_MAIN_PUSH == 'true'/;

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

/** A key template's family: its literal segments, e.g. `node-oracle-models`. */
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

/** Resolves `needs.prepare.outputs.<name>` cache keys from `prepare`'s env template. */
const resolveKey = (key, workflow) => {
  const ref = /^\$\{\{\s*needs\.prepare\.outputs\.([A-Za-z0-9_]+)\s*\}\}$/.exec(key);
  if (!ref) return key;
  const envName = ref[1].toUpperCase();
  const match = new RegExp(`^ {10}${envName}: (.+)$`, 'm').exec(workflow);
  if (!match) throw new Error(`${WORKFLOW_PATH}: missing ${envName} template in prepare`);
  return match[1].trim().replace('-IMAGE-', '-${{ ImageOS }}-');
};

/** The key template a save step writes, resolving `steps.<id>.outputs.cache-primary-key`. */
const saveTemplate = (step, steps, workflow) => {
  const key = keyOf(step);
  const ref = /steps\.([A-Za-z0-9_-]+)\.outputs\.cache-primary-key/.exec(key);
  if (!ref) return resolveKey(key, workflow);
  const restore = steps.find((candidate) => new RegExp(`^\\s+id: ${ref[1]}$`, 'm').test(candidate));
  if (!restore) throw new Error(`${WORKFLOW_PATH}: cache save reads unknown step ${ref[1]}`);
  return resolveKey(keyOf(restore), workflow);
};

const hasWrite = (text) => /:\s*['\"]?write(?:-all)?['\"]?\s*(?:[,}#]|$)/m.test(text);

const controllerCommands = new Set([
  'node "$RUNNER_TEMP/ci-prune.mjs" >> "$GITHUB_STEP_SUMMARY"',
  `|
          gh api -H 'Accept: application/vnd.github.raw+json' "repos/$GITHUB_REPOSITORY/contents/.github/scripts/ci-prune.mjs?ref=$GITHUB_SHA" > "$RUNNER_TEMP/ci-prune.mjs"`,
]);

const isMainController = (step, run) => {
  if (run.includes('$RUNNER_TEMP/ci-') || run.includes('/contents/.github/scripts/')) {
    if (stepIf(step) !== "env.CI_ON_MAIN_PUSH == 'true' && steps.main.outputs.live == 'true'")
      throw new Error('Controller requires current main');
    if (!controllerCommands.has(run)) throw new Error('Invalid main controller command');
    return true;
  }
  return false;
};
const assertControlSteps = ({ id, text }) => {
  for (const step of stepBlocks(text, 6)) {
    const action = /^\s*(?:- )?uses: (.+)$/m.exec(step)?.[1];
    if (action && !CONTROL_ACTIONS.test(action)) {
      throw new Error(`${WORKFLOW_PATH}: ${id} privileged job cannot use ${action}`);
    }
    const run = step.split(/^\s+(?:- )?run: ?/m)[1]?.trim() ?? '';
    if (run.includes('${{'))
      throw new Error(`${WORKFLOW_PATH}: ${id} privileged job cannot interpolate expressions`);
    if (isMainController(step, run)) continue;
    if (
      /\b(?:scripts\/|apps\/|packages\/|npm\b|pnpm\b|yarn\b|git\s+(?:checkout|clone)|source\b)/.test(
        run,
      ) ||
      /^\s*(?:node|bash|sh|python3?)\s+(?!-)[^\s]+\s*$/m.test(run) ||
      /^\s*\.\/\S+/m.test(run)
    ) {
      throw new Error(`${WORKFLOW_PATH}: ${id} privileged job cannot execute repo scripts`);
    }
  }
};

const assertPermissions = (workflow, jobs) => {
  const head = workflow.slice(0, workflow.search(/^jobs:\n/m));
  if (hasWrite(head)) throw new Error(`${WORKFLOW_PATH}: workflow-level write permission`);
  if (!/^permissions:\n  contents: read\n\S/m.test(head.replace(/\n\n/g, '\n'))) {
    throw new Error(`${WORKFLOW_PATH}: workflow must declare contents: read only`);
  }
  if (/continue-on-error/.test(workflow)) throw new Error(`${WORKFLOW_PATH}: continue-on-error`);
  for (const job of jobs) {
    const { id, text } = job;
    const writes = hasWrite(text);
    const token = /github\.token|secrets\./.test(text);
    if ((writes || token) && !WRITE_JOBS.includes(id)) {
      throw new Error(`${WORKFLOW_PATH}: ${id} must hold no write permission or token`);
    }
    if (WRITE_JOBS.includes(id)) assertControlSteps(job);
  }
  for (const reqId of ['prepare', 'products', 'products-nocache']) {
    const job = jobs.find((candidate) => candidate.id === reqId);
    if (!job || !/^ {4}permissions:\n {6}contents: read\n {4}\S/m.test(job.text)) {
      throw new Error(`${WORKFLOW_PATH}: ${reqId} must declare contents: read only`);
    }
  }
  const nocache = jobs.find((job) => job.id === 'products-nocache');
  if (
    !nocache ||
    /actions\/cache|setup-workspace|ci-products|live-main/.test(nocache.text) ||
    !/package-manager-cache: false/.test(nocache.text) ||
    !/ASHFOX_ORACLE_ROLE: nocache/.test(nocache.text) ||
    !/\bnpm ci\b/.test(nocache.text)
  ) {
    throw new Error(`${WORKFLOW_PATH}: products-nocache must be isolated and uncached`);
  }
  for (const job of jobs) {
    for (const step of stepBlocks(job.text, 6)) {
      if (/uses: actions\/checkout@/.test(step) && !/persist-credentials: false/.test(step)) {
        throw new Error(`${WORKFLOW_PATH}: ${job.id} checkout must set persist-credentials: false`);
      }
    }
  }
};

/** `{ family: template }` of every cache save, asserting the single write switch per saver. */
const assertCacheGuard = (id, step) => {
  if (
    !MAIN_PUSH.test(stepIf(step)) ||
    !stepIf(step).includes(
      id === 'quality'
        ? "steps.publish.outputs.live == 'true'"
        : "steps.live.outputs.current == 'true'",
    )
  ) {
    throw new Error(`${WORKFLOW_PATH}: ${id} saves a cache off CI_ON_MAIN_PUSH`);
  }
};
const cacheSavers = (jobs, action, workflow) => {
  const savers = [];
  for (const { id, text } of jobs) {
    const steps = stepBlocks(text, 6);
    for (const step of steps) {
      if (/uses: actions\/cache\/save@/.test(step)) {
        assertCacheGuard(id, step);
        savers.push(saveTemplate(step, steps, workflow));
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
      if (
        !condition.includes("steps.live.outputs.current == 'true'") ||
        !/inputs\.save-cache == 'true'/.test(condition) ||
        /github\./.test(condition)
      ) {
        throw new Error(`${ACTION_PATH}: save must be gated by the save-cache input alone`);
      }
      return saveTemplate(step, steps, action);
    });
};

/**
 * Live cache families of ci.yml and the setup-workspace action: every `key:` template, each
 * with exactly one saver gated by `CI_ON_MAIN_PUSH`. Returns `{ family: pattern }`.
 */
const liveCacheFamilies = (workflow, action) => {
  const jobs = jobBlocks(workflow);
  const savers = cacheSavers(jobs, action, workflow).map(cacheFamily);
  const templates = [...`${workflow}\n${action}`.matchAll(/^\s+key: (.+)$/gm)]
    .map((match) => match[1].trim())
    .filter((key) => !/cache-primary-key/.test(key))
    .map((key) => resolveKey(key, workflow));
  const families = new Map(templates.map((key) => [cacheFamily(key), familyPattern(key)]));
  for (const family of families.keys()) {
    const count = savers.filter((saver) => saver === family).length;
    if (count !== 1) {
      throw new Error(`${WORKFLOW_PATH}: cache family ${family} has ${count} savers; expected 1`);
    }
  }
  return Object.fromEntries(families);
};

// Composite steps run on their caller's VM. Inspect their cache keys and
// permissions alongside the calling job without adding any check records.
export const expandWorkSteps = (workflow) =>
  workflow.replace(
    /^      - uses: \.\/\.github\/actions\/ci-(static|products|delivery)\n(?:        .*\n)*/gm,
    (_, name) => {
      const action = readFileSync(
        path.join(ROOT, '.github/actions', 'ci-' + name, 'action.yml'),
        'utf8',
      );
      const steps = action.split('  steps:\n')[1];
      return steps.replace(/^    /gm, '      ');
    },
  );

const readAction = () => readFileSync(path.join(ROOT, ACTION_PATH), 'utf8');

/**
 * The current node_modules key uses the composite action's exact inputs. The action
 * doesn't expose its cache key, so verify the prepare output is that same template.
 */
const assertNodeModulesKey = (workflow, action) => {
  const key = actionSavers(action).find((template) => cacheFamily(template) === 'node-nm');
  const expected = key?.replace('inputs.node-version', 'env.NODE_VERSION');
  if (!expected || !workflow.includes(`          NM_KEY: ${expected}\n`)) {
    throw new Error(`${WORKFLOW_PATH}: nm_key must match the setup-workspace cache identity`);
  }
};

/** Parsed `needs` graph of a workflow, resolving YAML anchors (e.g. `&test-needs` / `*test-needs`). */
export const jobNeedsGraph = (workflow) => {
  const anchors = new Map();
  const graph = new Map();
  for (const { id, text } of jobBlocks(workflow)) {
    const inline = /^ {4}needs: ([A-Za-z0-9_-]+)$/m.exec(text);
    const alias = /^ {4}needs: \*([A-Za-z0-9_-]+)$/m.exec(text);
    const list = /^ {4}needs:(?: &([A-Za-z0-9_-]+))?\n((?: {6}- [A-Za-z0-9_-]+\n?)+)/m.exec(text);
    let deps = [];
    if (inline) deps = [inline[1]];
    else if (alias) deps = anchors.get(alias[1]) ?? [];
    else if (list) {
      deps = [...list[2].matchAll(/- ([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
      if (list[1]) anchors.set(list[1], deps);
    }
    graph.set(id, deps);
  }
  return graph;
};

/** Exact maximum antichain size (peak concurrent runners) over the transitive `needs` DAG. */
export const peakConcurrency = (workflow) => {
  const graph = jobNeedsGraph(workflow);
  const ids = [...graph.keys()];
  const ancestors = new Map();
  const visit = (id, stack = new Set()) => {
    if (ancestors.has(id)) return ancestors.get(id);
    if (stack.has(id)) throw new Error(`${WORKFLOW_PATH}: cyclic needs at ${id}`);
    stack.add(id);
    const set = new Set();
    for (const dep of graph.get(id) ?? []) {
      if (!graph.has(dep)) throw new Error(`${WORKFLOW_PATH}: ${id} needs unknown job ${dep}`);
      set.add(dep);
      for (const anc of visit(dep, stack)) set.add(anc);
    }
    stack.delete(id);
    ancestors.set(id, set);
    return set;
  };
  for (const id of ids) visit(id);
  let best = 0;
  const search = (start, chosen) => {
    if (chosen.length > best) best = chosen.length;
    if (chosen.length + (ids.length - start) <= best) return;
    for (let i = start; i < ids.length; i++) {
      const id = ids[i];
      if (chosen.every((other) => !ancestors.get(id).has(other) && !ancestors.get(other).has(id))) {
        chosen.push(id);
        search(i + 1, chosen);
        chosen.pop();
      }
    }
  };
  search(0, []);
  return best;
};

/** The ci.yml guard (#641): isolated write jobs, bounded waves, and one main-only saver per family. */
export const assertWorkflowGuards = (workflow, action = readAction()) => {
  const jobs = jobBlocks(workflow);
  assertPermissions(workflow, jobs);
  assertNodeModulesKey(workflow, action);
  const expanded = expandWorkSteps(workflow);
  const peak = peakConcurrency(workflow);
  if (peak > 4) throw new Error(`${WORKFLOW_PATH}: peak concurrency ${peak} exceeds 4`);
  return liveCacheFamilies(expanded, action);
};

export const assertCheckRecords = (workflow) => {
  const jobs = jobBlocks(workflow);
  if (/^ {4}(uses|strategy):/m.test(workflow))
    throw new Error('Unexpected matrix or reusable workflow');
  const records = jobs.map(({ id, text }) => {
    const name = /^    name: (.+)$/m.exec(text)?.[1];
    if (!id.startsWith('tests')) return id;
    const shard = Number(id.slice(5));
    if (
      !text.includes('      SHARD: ' + shard + '\n') ||
      name !== 'tests (' + shard + ')' ||
      /^    if:/m.test(text)
    )
      throw new Error('Invalid test shard');
    return name;
  });
  const expected = [
    'prepare',
    'static',
    'products',
    'products-nocache',
    'tests (1)',
    'tests (2)',
    'tests (3)',
    'tests (4)',
    'quality',
  ];
  if (records.join('|') !== expected.join('|'))
    throw new Error('Unexpected check records ' + records);
  return records;
};
