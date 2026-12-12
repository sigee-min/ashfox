import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_PATH = '.github/workflows/ci.yml';
const ACTION_PATH = '.github/actions/setup-workspace/action.yml';

/** No checkout. Only live main may fetch its two SHA-pinned control modules. */
const WRITE_JOBS = Object.freeze(['quality']);
const CONTROL_ACTIONS =
  /^actions\/(?:setup-node|download-artifact|upload-artifact\/merge|cache\/save)@/;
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

const hasWrite = (text) => /:\s*['\"]?write(?:-all)?['\"]?\s*(?:[,}#]|$)/m.test(text);

const controllerCommands = new Set([
  'node "$RUNNER_TEMP/ci-merge.mjs"',
  'node "$RUNNER_TEMP/ci-prune.mjs" >> "$GITHUB_STEP_SUMMARY"',
  `|
          for controller in ci-merge.mjs ci-prune.mjs; do
            gh api -H 'Accept: application/vnd.github.raw+json' "repos/$GITHUB_REPOSITORY/contents/.github/scripts/$controller?ref=$GITHUB_SHA" > "$RUNNER_TEMP/$controller"
          done`,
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
  const prepare = jobs.find((job) => job.id === 'prepare');
  if (!prepare || !/^ {4}permissions:\n {6}contents: read\n {4}\S/m.test(prepare.text)) {
    throw new Error(`${WORKFLOW_PATH}: prepare must declare contents: read only`);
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
const cacheSavers = (jobs, action) => {
  const savers = [];
  for (const { id, text } of jobs) {
    const steps = stepBlocks(text, 6);
    for (const step of steps) {
      if (/uses: actions\/cache\/save@/.test(step)) {
        assertCacheGuard(id, step);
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
      if (
        !condition.includes("steps.live.outputs.current == 'true'") ||
        !/inputs\.save-cache == 'true'/.test(condition) ||
        /github\./.test(condition)
      ) {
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
  if (families.has('node-oracle')) {
    throw new Error(
      `${WORKFLOW_PATH}: aggregate node-oracle family is retired; use per-domain keys`,
    );
  }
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

/** The ci.yml guard (#641): isolated write jobs and one main-only saver per family. */
export const assertWorkflowGuards = (workflow, action = readAction()) => {
  const jobs = jobBlocks(workflow);
  assertPermissions(workflow, jobs);
  assertNodeModulesKey(workflow, action);
  return liveCacheFamilies(expandWorkSteps(workflow), action);
};

export const assertCheckRecords = (workflow, matrix) => {
  const jobs = jobBlocks(workflow);
  if (/^ {4}(uses|strategy):/m.test(workflow))
    throw new Error('Unexpected matrix or reusable workflow');
  const records = jobs.map(({ id, text }) => {
    const name = /^    name: (.+)$/m.exec(text)?.[1];
    if (!id.startsWith('tests')) return name ?? id;
    const index = Number(id.slice(5)) - 1;
    const shard = matrix.include[index]?.shard;
    if (!shard || index !== shard - 1) throw new Error('Unexpected check records');
    const row = 'fromJSON(needs.prepare.outputs.matrix).include[' + index + ']';
    if (
      !text.includes('    if: ' + row + '.run\n') ||
      !text.includes('toJSON(' + row + ')') ||
      !text.includes('    SHARD: ' + shard + '\n')
    )
      throw new Error('Invalid test matrix');
    return name;
  });
  const expected = ['prepare', 'products', 'tests (1)', 'tests (2)', 'tests (3)', 'quality'];
  if (records.join('|') !== expected.join('|') || matrix.include.length !== records.length - 3)
    throw new Error('Unexpected check records ' + records);
  return records;
};
