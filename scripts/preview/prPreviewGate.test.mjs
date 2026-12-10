import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  decidePreview,
  evaluatePreview,
  PR_PREVIEW_VIEWS,
  resolvePreviewPr,
} from './prPreviewGate.mjs';

const repo = 'sigee-hub/ashfox';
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
      ['library/std/sound/hit.ashfox'],
      ['showcase/assets/sounds/storm.ashfox'],
      [],
    ].map((changedFiles) => [{ changedFiles }, 'visual changes']),
  ];
  for (const [patch, reason] of inputs) {
    const decision = decidePreview({ ...trusted, ...patch });
    assert.equal(decision.run, false, JSON.stringify(patch));
    assert.ok(decision.reason.includes(reason), decision.reason);
  }
});

test('the canonical view list matches declared showcase previews', () => {
  assert.equal(PR_PREVIEW_VIEWS.length, 2);
  for (const { world, view } of PR_PREVIEW_VIEWS) {
    const source = readFileSync(new URL(`../../${world}`, import.meta.url), 'utf8');
    assert.match(source, new RegExp(`^\\s*preview\\s+${view}\\s*\\{`, 'm'), world);
  }
});

test('workflow preserves the read-only render and trusted write-job boundary', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/pr-preview.yml', import.meta.url),
    'utf8',
  );
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const [header, render, publish, cleanup] = workflow.split(/^  (?:render|publish|cleanup):\s*$/mu);
  assert.match(header, /workflow_run:\s+workflows: \[ci\]\s+types: \[completed\]/u);
  assert.match(header, /pull_request:\s+types: \[closed\]/u);
  assert.doesNotMatch(workflow, /pull_request_target|secrets\.|actions\/cache\/save/u);
  assert.doesNotMatch(header, /:\s*write\s*$/mu);
  assert.doesNotMatch(render, /:\s*write\s*$/mu);
  assert.match(render, /ref: \$\{\{ steps\.gate\.outputs\.sha \}\}\s+persist-credentials: false/u);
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

const pull = (number = 789, state = 'open', headRepo = repo) => ({
  number,
  state,
  head: { repo: { full_name: headRepo }, sha },
  base: { repo: { full_name: repo } },
  user: { login: trusted.author },
  changed_files: 1,
});
const event = (pullRequests = []) => ({
  workflow_run: {
    conclusion: 'success',
    event: 'pull_request',
    head_repository: { full_name: repo },
    head_sha: sha,
    pull_requests: pullRequests,
  },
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

test('API gate reads closing issues and labels, and rejects stale or incomplete inputs', () => {
  const gh = (args) => {
    if (args[1] === `repos/${repo}/pulls/789`) return pull();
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
