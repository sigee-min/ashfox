import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  decidePreview,
  evaluatePreview,
  previewManifest,
  resolvePreviewPr,
} from './prPreviewGate.mjs';
import release from '../release/repository.js';

const { repository: repo } = release;
const sha = 'a'.repeat(40);
const trusted = {
  author: 'sigee-min',
  headRepo: repo,
  baseRepo: repo,
  linkedIssues: [
    { number: 789, labels: ['feature'] },
    { number: 12, labels: ['bug'] },
  ],
  changedFiles: ['packages/render-core/src/worldRender.ts'],
};

test('both trusted authors may render a same-repository feature PR', () => {
  for (const author of ['sigee-min', 'nAhYUN22']) {
    const decision = decidePreview({ ...trusted, author });
    assert.equal(decision.run, true);
    assert.deepEqual(decision.issueNumbers, [789]);
  }
  assert.deepEqual(
    decidePreview({
      ...trusted,
      linkedIssues: [
        { number: 789, labels: ['feature'] },
        { number: 4, labels: ['feature'] },
        { number: 789, labels: ['feature'] },
      ],
    }).issueNumbers,
    [4, 789],
  );
});

test('every ineligible trust, relationship and path boundary skips with a reason', () => {
  const inputs = [
    [{ author: 'someone-else' }, 'trusted'],
    [{ author: 'dependabot[bot]' }, 'trusted'],
    [{ headRepo: 'someone-else/ashfox' }, 'base repository'],
    [{ headRepo: null }, 'base repository'],
    [{ linkedIssues: [] }, 'feature issue'],
    [{ linkedIssues: [{ number: 12, labels: ['scout', 'bug'] }] }, 'feature issue'],
    ...[
      ['docs/guides/observe.md'],
      ['.github/workflows/ci.yml'],
      ['package.json'],
      ['packages/audio-core/src/index.ts'],
      ['packages/library/std/sound/hit.ashfox'],
      ['docs/showcase/assets/sounds/evening_marsh.ashfox'],
      [],
    ].map((changedFiles) => [{ changedFiles }, 'visual changes']),
  ];
  for (const [patch, reason] of inputs) {
    const decision = decidePreview({ ...trusted, ...patch });
    assert.equal(decision.run, false, JSON.stringify(patch));
    assert.ok(decision.reason.includes(reason), decision.reason);
  }
});

test('the manifest selects two declared previews from the supplied checkout', () => {
  const read = (file) => readFileSync(new URL('../../' + file, import.meta.url));
  const select = (paths, source = read) =>
    previewManifest({ sha }, (file) =>
      file.endsWith('.ashfoxworkspace')
        ? Buffer.from(
            JSON.stringify({
              packages: [
                {
                  name: 'worlds',
                  root: 'assets/worlds',
                  manifest: { entries: paths.map((path) => ({ path })) },
                },
              ],
            }),
          )
        : source(file),
    ).views.map((v) => v.view);
  const harbor = 'fantasy_harbor.ashfox';
  assert.deepEqual(select([harbor]), ['harbor_panorama', 'alley_night']);
  assert.deepEqual(select([harbor, 'watershed_frontier.ashfox']), ['harbor_panorama', 'upstream']);
  for (const text of ['preview only {}', 'preview bad-view {}\npreview a {}\npreview b {}'])
    assert.throws(() => select([harbor], () => Buffer.from(text)));
  for (const paths of [[], ['../' + harbor], ['missing.ashfox'], [harbor, harbor]])
    assert.throws(() => select(paths));
});

test('workflow preserves the read-only render and trusted write-job boundary', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/pr-preview.yml', import.meta.url),
    'utf8',
  );
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const [header, gate, render, publish, cleanup] = workflow.split(
    /^  (?:gate|render|publish|cleanup):\s*$/mu,
  );
  assert.match(header, /workflow_run:\s+workflows: \[ci\]\s+types: \[completed\]/u);
  assert.match(header, /pull_request:\s+types: \[closed\]/u);
  assert.doesNotMatch(workflow, /pull_request_target|secrets\.|actions\/cache\/save/u);
  assert.doesNotMatch(header, /:\s*write\s*$/mu);
  assert.doesNotMatch(gate, /:\s*write\s*$/mu);
  assert.doesNotMatch(render, /:\s*write\s*$/mu);
  assert.match(render, /ref: \$\{\{ needs\.gate\.outputs\.sha \}\}\s+persist-credentials: false/u);
  assert.match(render, /save-cache: 'false'/u);
  for (const job of [publish, cleanup]) {
    assert.match(job, /contents: write/u);
    assert.equal([...job.matchAll(/\bref: (.+)$/gmu)].map((match) => match[1]).join(), 'main');
    assert.doesNotMatch(job, /npm |\.\/\.github\/actions\/setup-workspace/u);
  }
  assert.match(publish, /pull-requests: write/u);
  for (const [, action] of workflow.matchAll(/^\s*- uses: (actions\/[^\s]+)$/gmu)) {
    assert.ok(ci.includes(`uses: ${action}`), `Preview action version differs from CI: ${action}`);
  }
});

test('only eligible same-head renders supersede work; pending cleanup cannot be displaced', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/pr-preview.yml', import.meta.url),
    'utf8',
  );
  const [header, gate, render, publish, cleanup] = workflow.split(
    /^  (?:gate|render|publish|cleanup):\s*$/mu,
  );
  for (const section of [header, gate]) assert.doesNotMatch(section, /\bconcurrency:/u);
  assert.match(render, /needs: gate\s+if: needs\.gate\.outputs\.run == 'true'/u);
  assert.match(
    render,
    /group: pr-preview-render-\$\{\{ needs\.gate\.outputs\.pr \}\}-\$\{\{ needs\.gate\.outputs\.sha \}\}\s+cancel-in-progress: true/u,
  );
  assert.match(publish, /needs: \[gate, render\]/u);
  assert.match(publish, /needs\.gate\.outputs\.run == 'true'/u);
  assert.match(
    publish,
    /needs\.render\.result == 'success' \|\| needs\.render\.result == 'failure'/u,
  );
  for (const job of [publish, cleanup]) {
    assert.match(job, /group: pr-preview-write-/u);
    assert.match(job, /queue: max\s+cancel-in-progress: false/u);
  }
  assert.match(publish, /group: pr-preview-write-\$\{\{ needs\.gate\.outputs\.pr \}\}/u);
  assert.match(cleanup, /group: pr-preview-write-\$\{\{ github\.event\.pull_request\.number \}\}/u);
  assert.match(cleanup, /if: github\.event_name == 'pull_request'/u);
});

const pull = (number = 789, state = 'open', headRepo = repo) => ({
  number,
  state,
  head: { repo: { full_name: headRepo }, sha },
  base: { repo: { full_name: repo } },
  user: { login: trusted.author },
  changed_files: 1,
});
const ciRun = (overrides = {}) => ({
  status: 'completed',
  conclusion: 'success',
  event: 'pull_request',
  head_repository: { full_name: repo },
  head_sha: sha,
  run_number: 42,
  pull_requests: [{ number: 789 }],
  ...overrides,
});
const event = (pullRequests = []) => ({
  workflow_run: ciRun({ pull_requests: pullRequests }),
});

test('workflow-run resolution prefers its PR and fails closed on ambiguous fallback', () => {
  const unexpected = () => assert.fail('Unexpected GitHub request');
  assert.equal(resolvePreviewPr('workflow_run', event([{ number: 789 }]), repo, unexpected), 789);
  assert.equal(
    resolvePreviewPr('workflow_dispatch', { inputs: { pr: '789' } }, repo, unexpected),
    789,
  );
  assert.equal(
    resolvePreviewPr('workflow_dispatch', { inputs: { pr: '1.5' } }, repo, unexpected),
    null,
  );
  const fallback = (pulls) => (args) => {
    assert.deepEqual(args, [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/commits/${sha}/pulls?per_page=100`,
    ]);
    return [pulls];
  };
  assert.equal(
    resolvePreviewPr(
      'workflow_run',
      event(),
      repo,
      fallback([pull(12, 'closed'), pull(34, 'open', 'fork/ashfox'), pull()]),
    ),
    789,
  );
  assert.equal(resolvePreviewPr('workflow_run', event(), repo, fallback([pull(), pull(12)])), null);
  const moved = pull(12);
  moved.head.sha = 'b'.repeat(40);
  assert.equal(resolvePreviewPr('workflow_run', event(), repo, fallback([pull(), moved])), null);
  assert.equal(resolvePreviewPr('workflow_run', event(), repo, fallback([])), null);
  const failed = event();
  failed.workflow_run.conclusion = 'failure';
  assert.equal(resolvePreviewPr('workflow_run', failed, repo, unexpected), null);
});

const previewApi =
  (pr = pull(), ciPages = [[ciRun()]]) =>
  (args) => {
    if (args[1] === `repos/${repo}/pulls/789`) return pr;
    const ci = `repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`;
    if (args.includes(ci)) {
      assert.deepEqual(args, ['api', '--paginate', '--slurp', ci]);
      return ciPages.map((workflow_runs) => ({ workflow_runs }));
    }
    if (args.includes(`repos/${repo}/commits/${pr.head.sha}/pulls?per_page=100`)) return [[pr]];
    if (args.includes(`repos/${repo}/pulls/789/files?per_page=100`))
      return [[{ filename: trusted.changedFiles[0] }]];
    if (args.includes('graphql')) {
      assert.ok(args.some((arg) => arg.includes('closingIssuesReferences')));
      return [
        {
          data: {
            repository: {
              pullRequest: {
                closingIssuesReferences: {
                  nodes: [{ number: 789, repository: { nameWithOwner: repo } }],
                },
              },
            },
          },
        },
      ];
    }
    if (args.includes(`repos/${repo}/issues/789/labels?per_page=100`))
      return [[{ name: 'feature' }]];
    assert.fail(`Unexpected ${args}`);
  };

test('API gate reads closing issues and labels, and rejects stale or incomplete inputs', () => {
  const gh = previewApi();
  assert.deepEqual(evaluatePreview('workflow_run', event([{ number: 789 }]), repo, gh), {
    run: true,
    reason: 'Trusted feature PR with visual changes',
    issueNumbers: [789],
    pr: 789,
    sha,
  });
  assert.equal(evaluatePreview('workflow_dispatch', { inputs: { pr: '789' } }, repo, gh).run, true);
  const untrusted = pull();
  untrusted.user.login = 'dependabot[bot]';
  assert.match(
    evaluatePreview('workflow_dispatch', { inputs: { pr: '789' } }, repo, (args) => {
      assert.deepEqual(args, ['api', `repos/${repo}/pulls/789`]);
      return untrusted;
    }).reason,
    /not trusted/,
  );
  const stale = event([{ number: 789 }]);
  stale.workflow_run.head_sha = 'b'.repeat(40);
  assert.match(evaluatePreview('workflow_run', stale, repo, gh).reason, /stale/);
  assert.match(
    evaluatePreview('workflow_run', event([{ number: 789 }]), repo, (args) =>
      args.includes(`repos/${repo}/pulls/789/files?per_page=100`) ? [[]] : gh(args),
    ).reason,
    /Incomplete/,
  );
  assert.match(
    evaluatePreview('workflow_run', event([{ number: 789 }]), repo, () => pull(789, 'closed'))
      .reason,
    /closed/,
  );
});

test('manual dispatch requires the latest completed successful PR CI for the exact head', () => {
  const dispatch = { inputs: { pr: '789' } };
  const decide = (runs) =>
    evaluatePreview('workflow_dispatch', dispatch, repo, previewApi(pull(), runs));
  assert.equal(decide([[ciRun()]]).run, true);
  assert.equal(decide([[ciRun({ pull_requests: [] })]]).run, true);
  const cases = [
    ['absent', [[]]],
    ['pending', [[ciRun({ status: 'in_progress', conclusion: null })]]],
    ['failed', [[ciRun({ conclusion: 'failure' })]]],
    ['stale', [[ciRun({ head_sha: 'b'.repeat(40) })]]],
    ['wrong PR', [[ciRun({ pull_requests: [{ number: 12 }] })]]],
    ['push CI', [[ciRun({ event: 'push' })]]],
    ['fork CI', [[ciRun({ head_repository: { full_name: 'fork/ashfox' } })]]],
    ['newer pending', [[ciRun()], [ciRun({ run_number: 43, status: 'queued', conclusion: null })]]],
    ['newer failed', [[ciRun()], [ciRun({ run_number: 43, conclusion: 'failure' })]]],
  ];
  for (const [name, runs] of cases) {
    const decision = decide(runs);
    assert.equal(decision.run, false, name);
    assert.match(decision.reason, /successful current PR CI/, name);
  }
  assert.equal(decide([[ciRun({ conclusion: 'failure' })], [ciRun({ run_number: 43 })]]).run, true);
});

test('out-of-order CI completions cannot admit older heads or closed PRs to rendering', () => {
  const current = event([{ number: 789 }]);
  const gh = previewApi();
  assert.equal(evaluatePreview('workflow_run', current, repo, gh).run, true);
  const stale = event([{ number: 789 }]);
  stale.workflow_run.head_sha = 'b'.repeat(40);
  assert.match(evaluatePreview('workflow_run', stale, repo, gh).reason, /stale/);
  stale.workflow_run.conclusion = 'failure';
  assert.equal(evaluatePreview('workflow_run', stale, repo, gh).run, false);
  for (const runs of [
    [[]],
    [[ciRun()], [ciRun({ run_number: 43, status: 'queued', conclusion: null })]],
    [[ciRun()], [ciRun({ run_number: 43, conclusion: 'failure' })]],
  ]) {
    assert.equal(
      evaluatePreview('workflow_run', current, repo, previewApi(pull(), runs)).run,
      false,
    );
  }
  assert.match(
    evaluatePreview('workflow_run', current, repo, previewApi(pull(789, 'closed'))).reason,
    /closed/,
  );
});

test('the gate rejects a head or PR state changed while checking eligibility', () => {
  for (const changed of [
    pull(789, 'closed'),
    pull(789, 'open', 'fork/ashfox'),
    { ...pull(), head: { ...pull().head, sha: 'b'.repeat(40) } },
  ]) {
    let reads = 0;
    const gh = (args) => {
      if (args[1] === `repos/${repo}/pulls/789` && ++reads === 2) return changed;
      return previewApi()(args);
    };
    assert.equal(evaluatePreview('workflow_run', event([{ number: 789 }]), repo, gh).run, false);
  }
});
