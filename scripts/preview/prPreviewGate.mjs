import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const GLOBAL_INPUTS = new Set(['package.json', 'package-lock.json', 'tsconfig.json']);

const GLOBAL_PREFIXES = Object.freeze([
  'packages/asset-build/src/entries/',
  'packages/asset-build/src/node/domainEntries.ts',
  'packages/engine-core/src/shared/',
  'packages/engine-core/src/core/',
  'packages/engine-core/tests/support/',
  'packages/internal-contracts/',
]);

const SOUND_EXACT = new Set(['packages/engine-core/src/compiler/directory/sound.ts']);

const SOUND_PREFIXES = Object.freeze([
  'packages/audio-core/',
  'packages/library/std/sound/',
  'packages/engine-core/src/project/sound/',
]);

const VISUAL_PREFIXES = Object.freeze([
  'packages/render-core/',
  'packages/engine-core/',
  'packages/library/',
  'docs/showcase/',
  'packages/asset-build/',
  'apps/cli/src/observe/',
]);
const ENGINE_LEAF_TEST_RE = /^packages\/engine-core\/tests\/.+\.test\.ts$/u;

const isEngineLeafTest = (file) => ENGINE_LEAF_TEST_RE.test(file);

const matchesPrefix = (file, prefixes) => prefixes.some((prefix) => file.startsWith(prefix));

const isNonVisualGlobalInput = (file) =>
  GLOBAL_INPUTS.has(file) ||
  file === 'packages/engine-core/src/index.ts' ||
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|captureGroups\.json)$/.test(
    file,
  ) ||
  /^(?:apps|packages)\/[^/]+\/(?:package\.json|run\.js|tsconfig.*\.json)$/.test(file) ||
  /^tsconfig\.[^/]+\.json$/u.test(file) ||
  matchesPrefix(file, GLOBAL_PREFIXES);

const normalizeFiles = (files) =>
  files
    .map((entry) =>
      String(entry ?? '')
        .replace(/\\/g, '/')
        .trim(),
    )
    .filter(Boolean);

const classifyPreviewScope = (files) => ({
  visual:
    Array.isArray(files) &&
    normalizeFiles(files).some(
      (file) =>
        !isNonVisualGlobalInput(file) &&
        !isEngineLeafTest(file) &&
        !SOUND_EXACT.has(file) &&
        !matchesPrefix(file, SOUND_PREFIXES) &&
        !file.startsWith('docs/showcase/assets/sounds/') &&
        matchesPrefix(file, VISUAL_PREFIXES),
    ),
});

const TRUSTED_PR_AUTHORS = Object.freeze(['sigee-min', 'nAhYUN22']);

const MAX_SOURCE = 1024 * 1024;
const previewViews = (read) => {
  const source = (file) => {
    const bytes = read(file);
    if (bytes.length > MAX_SOURCE) throw new Error('Preview declaration too large');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const workspace = JSON.parse(source('docs/showcase/.ashfoxworkspace'));
  const packages = workspace.packages.filter((pkg) => pkg.name === 'worlds');
  const worlds = packages[0];
  if (packages.length !== 1 || worlds.root !== 'assets/worlds')
    throw new Error('Invalid preview world package');
  const entries = worlds.manifest.entries;
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.some(({ path }) => typeof path !== 'string' || !/^[\w-]{1,100}\.ashfox$/u.test(path)) ||
    new Set(entries.map((entry) => entry.path)).size !== entries.length
  )
    throw new Error('Invalid preview world entries');
  const declarations = ({ path }) => {
    const world = 'docs/showcase/assets/worlds/' + path;
    const views = [
      ...source(world).matchAll(/^[ \t]*preview\b(?:\s+([a-zA-Z_]\w{0,99})\s*\{)?/gmu),
    ].map((m) => m[1]);
    if (views.includes(undefined)) throw new Error('Invalid preview declaration');
    return { world, views };
  };
  const first = declarations(entries[0]);
  const last = entries.length === 1 ? first : declarations(entries.at(-1));
  const second =
    first === last ? last.views.find((view) => view !== first.views[0]) : last.views[1];
  if (!first.views[0] || !second) throw new Error('Missing preview declarations');
  return [
    { world: first.world, view: first.views[0] },
    { world: last.world, view: second },
  ];
};

const skip = (reason) => ({ run: false, reason, issueNumbers: [] });

const rejectIdentity = ({ author, headRepo, baseRepo }) => {
  if (!TRUSTED_PR_AUTHORS.includes(author)) return skip('PR author is not trusted');
  if (!headRepo || headRepo !== baseRepo) return skip('PR head is not in the base repository');
  return null;
};

export const decidePreview = ({ author, headRepo, baseRepo, linkedIssues, changedFiles }) => {
  const rejection = rejectIdentity({ author, headRepo, baseRepo });
  if (rejection) return rejection;
  const issueNumbers = [
    ...new Set(
      linkedIssues.filter((issue) => issue.labels.includes('feature')).map((issue) => issue.number),
    ),
  ].sort((a, b) => a - b);
  if (!issueNumbers.length) return skip('No linked feature issue');
  if (!classifyPreviewScope(changedFiles).visual) return skip('No visual changes');
  return { run: true, reason: 'Trusted feature PR with visual changes', issueNumbers };
};

export const previewShortSha = (sha) => sha.slice(0, 12);

export const previewFilename = (sha, { world, view }) =>
  `${previewShortSha(sha)}-${path.basename(world, '.ashfox')}-${view}.png`;

export const previewManifest = ({ pr, sha, issueNumbers }, read, status = 'failed') => ({
  pr,
  sha,
  issueNumbers,
  views: previewViews(read).map(({ world, view }) => ({ world, view, status })),
});

export const runGh = (args) =>
  JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  );

export const readPr = (repo, pr, gh = runGh) => gh(['api', `repos/${repo}/pulls/${pr}`]);

export const readPages = (gh, endpoint) => gh(['api', '--paginate', '--slurp', endpoint]).flat();

export const validPreviewNumber = (value) => Number.isSafeInteger(value) && value > 0;

const isPrCiRun = (run, repo) =>
  run?.event === 'pull_request' && run.head_repository?.full_name === repo;

const isSuccessfulCi = (run, repo) =>
  isPrCiRun(run, repo) && run.status === 'completed' && run.conclusion === 'success';

export const resolvePreviewPr = (eventName, event, repo, gh = runGh) => {
  if (eventName === 'workflow_dispatch') {
    const pr = Number(event.inputs?.pr);
    return validPreviewNumber(pr) ? pr : null;
  }
  if (eventName !== 'workflow_run') return null;
  const run = event.workflow_run;
  return isSuccessfulCi(run, repo) ? resolveRunPr(run, repo, gh) : null;
};

const resolveRunPr = (run, repo, gh) => {
  if (run.pull_requests?.length) {
    const pr = run.pull_requests[0].number;
    return validPreviewNumber(pr) ? pr : null;
  }
  const associated = readPages(gh, `repos/${repo}/commits/${run.head_sha}/pulls?per_page=100`);
  const matches = associated.filter(
    (pr) =>
      pr.state === 'open' && pr.head?.repo?.full_name === repo && validPreviewNumber(pr.number),
  );
  return matches.length === 1 ? matches[0].number : null;
};

const hasGreenCi = (repo, pr, sha, gh) => {
  const endpoint = `repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`;
  const pages = gh(['api', '--paginate', '--slurp', endpoint]);
  // Do not filter by conclusion: a newer pending or failed run supersedes an older green run.
  const latest = pages
    .flatMap((page) => page.workflow_runs)
    .filter(
      (run) =>
        isPrCiRun(run, repo) &&
        run.head_sha === sha &&
        (!run.pull_requests?.length || resolveRunPr(run, repo, gh) === pr),
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
  return isSuccessfulCi(latest, repo) && resolveRunPr(latest, repo, gh) === pr;
};

const CLOSING_ISSUES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100, after: $endCursor) {
        nodes { number repository { nameWithOwner } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const readLinkedIssues = (repo, pr, gh) => {
  const [owner, name] = repo.split('/');
  const pages = gh([
    'api',
    'graphql',
    '--paginate',
    '--slurp',
    '-f',
    `query=${CLOSING_ISSUES_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${pr}`,
  ]);
  return pages
    .flatMap((page) => page.data.repository.pullRequest.closingIssuesReferences.nodes)
    .map((issue) => ({
      number: issue.number,
      labels: readPages(
        gh,
        `repos/${issue.repository.nameWithOwner}/issues/${issue.number}/labels?per_page=100`,
      ).map((label) => label.name),
    }));
};

export const evaluatePreview = (eventName, event, repo, gh = runGh) => {
  const number = resolvePreviewPr(eventName, event, repo, gh);
  if (number === null) return skip('No unique eligible PR for this run');
  const pr = readPr(repo, number, gh);
  if (pr.state !== 'open') return skip('PR is closed');
  if (eventName === 'workflow_run' && pr.head.sha !== event.workflow_run.head_sha) {
    return skip('CI run has a stale head SHA');
  }
  const identity = {
    author: pr.user.login,
    headRepo: pr.head.repo?.full_name,
    baseRepo: pr.base.repo.full_name,
  };
  const rejection = rejectIdentity(identity);
  if (rejection) return rejection;
  const files = readPages(gh, `repos/${repo}/pulls/${number}/files?per_page=100`);
  if (files.length !== pr.changed_files) return skip('Incomplete changed-file list');
  const decision = decidePreview({
    ...identity,
    linkedIssues: readLinkedIssues(repo, number, gh),
    changedFiles: files.map((file) => file.filename),
  });
  if (!decision.run) return decision;
  if (!hasGreenCi(repo, number, pr.head.sha, gh)) return skip('No successful current PR CI');
  const current = readPr(repo, number, gh);
  if (current.state !== 'open') return skip('PR is closed');
  if (current.head.sha !== pr.head.sha || current.head.repo?.full_name !== repo)
    return skip('PR head changed during the gate');
  return { ...decision, pr: number, sha: pr.head.sha };
};

const writeManifest = (dir, manifest) =>
  writeFileSync(path.join(dir, 'preview.json'), `${JSON.stringify(manifest)}\n`);

const gate = (env) => {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const decision = evaluatePreview(env.GITHUB_EVENT_NAME, event, env.GITHUB_REPOSITORY);
  const lines = [`run=${decision.run}`];
  if (decision.run) {
    lines.push(
      `pr=${decision.pr}`,
      `sha=${decision.sha}`,
      `issues=${JSON.stringify(decision.issueNumbers)}`,
    );
  }
  appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `Preview: ${decision.reason}.\n`);
};

const render = (env) => {
  const dir = env.PREVIEW_DIR;
  if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== env.PREVIEW_SHA)
    throw new Error('Unexpected preview checkout');
  const manifest = previewManifest(
    {
      pr: Number(env.PREVIEW_PR),
      sha: env.PREVIEW_SHA,
      issueNumbers: JSON.parse(env.PREVIEW_ISSUES),
    },
    (file) => {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_SOURCE || realpathSync(file) !== path.resolve(file))
        throw new Error('Invalid preview declaration');
      return readFileSync(file);
    },
  );
  mkdirSync(dir, { recursive: true });
  writeManifest(dir, manifest);
  for (const entry of manifest.views) {
    try {
      execFileSync(
        process.execPath,
        [
          'apps/cli/dist/ashfox.cjs',
          'render',
          entry.world,
          '--view',
          entry.view,
          '--output',
          path.join(dir, previewFilename(manifest.sha, entry)),
        ],
        {
          stdio: 'inherit',
        },
      );
      entry.status = 'rendered';
    } catch {
      entry.status = 'failed';
    }
    writeManifest(dir, manifest);
  }
  if (manifest.views.some((entry) => entry.status !== 'rendered')) process.exitCode = 1;
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  if (process.argv[2] === 'render') render(process.env);
  else if (process.argv[2] === 'gate') gate(process.env);
  else throw new Error('Expected gate or render');
}
