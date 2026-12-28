import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { previewFilename } from './prPreviewGate.mjs';
import { cleanupPreviews, publishPreview } from './prPreviewPublish.mjs';
import release from '../release/repository.js';

const { repository: repo } = release;
const shaA = 'a'.repeat(40);
const shaB = 'b'.repeat(40);
const ref = 'refs/heads/pr-previews';
const marker = '<!-- ashfox-feature-preview -->';
const bot = 'github-actions[bot]';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJQ0AAAAASUVORK5CYII=',
  'base64',
);

const harbor = 'docs/showcase/assets/worlds/fantasy_harbor.ashfox';
const frontier = 'docs/showcase/assets/worlds/watershed_frontier.ashfox';
const views = (sha) => [
  { world: harbor, view: 'harbor_panorama', status: 'rendered' },
  sha === shaA
    ? { world: harbor, view: 'alley_night', status: 'rendered' }
    : { world: frontier, view: 'upstream', status: 'rendered' },
];
const manifest = ({ pr, sha, issueNumbers }) => ({ pr, sha, issueNumbers, views: views(sha) });
const names = (pr, sha) =>
  views(sha)
    .map((entry) => `pr-${pr}/${previewFilename(sha, entry)}`)
    .sort();

const fixture = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'preview-tests-'));
  const remote = path.join(dir, 'remote.git');
  const local = path.join(dir, 'checkout');
  mkdirSync(local);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const git = (args, { env, input } = {}) => {
    calls.push(args);
    return execFileSync('git', args, {
      cwd: local,
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...env,
        GIT_AUTHOR_NAME: bot,
        GIT_COMMITTER_NAME: bot,
        GIT_AUTHOR_EMAIL: 'bot@example.com',
        GIT_COMMITTER_EMAIL: 'bot@example.com',
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      },
    });
  };
  git(['init', '--bare', '--quiet', remote]);
  git(['init', '--quiet']);
  git(['remote', 'add', 'origin', remote]);
  const remoteGit = (...args) => git(['--git-dir', remote, ...args]);
  const head = () => remoteGit('rev-parse', ref).trim();
  const files = () =>
    remoteGit('ls-tree', '-r', '--name-only', ref).trim().split('\n').filter(Boolean);
  const comments = new Map();
  const states = new Map();
  const commentCalls = [];
  const gh = (args) => {
    if (args[1] === 'graphql') {
      const [sha, file] = args.at(-1).slice('expression='.length).split(':');
      assert.ok([shaA, shaB].includes(sha));
      const entries = [...new Set(views(sha).map((v) => path.basename(v.world)))].map((path) => ({
        path,
      }));
      const text = {
        'docs/showcase/.ashfoxworkspace': JSON.stringify({
          packages: [{ name: 'worlds', root: 'assets/worlds', manifest: { entries } }],
        }),
        [harbor]: 'preview harbor_panorama {}\npreview alley_night {}',
        [frontier]: 'preview rowan_evening {}\npreview upstream {}',
      }[file];
      return {
        data: {
          repository: {
            object: { text, byteSize: text.length, isTruncated: false, isBinary: false },
          },
        },
      };
    }
    const read = args[1]?.match(/\/pulls\/(\d+)$/u);
    if (read) return states.get(Number(read[1]));
    const list = args[3]?.match(/\/issues\/(\d+)\/comments\?/u);
    if (list) return [comments.get(Number(list[1])) ?? []];
    commentCalls.push(args);
    const body = args.at(-1).slice('body='.length);
    if (args[2] === 'POST') {
      const pr = Number(args[3].match(/\/issues\/(\d+)\/comments$/u)[1]);
      if (!comments.has(pr)) comments.set(pr, []);
      comments.get(pr).push({ id: 100 + pr, user: { login: bot }, body });
    } else if (args[2] === 'PATCH') {
      const id = Number(args[3].split('/').at(-1));
      const comment = [...comments.values()].flat().find((entry) => entry.id === id);
      assert.ok(comment);
      comment.body = body;
    } else assert.fail(`Unexpected gh call ${args}`);
    return {};
  };
  const state = (pr, sha, status = 'open') =>
    states.set(pr, {
      state: status,
      head: { sha, repo: { full_name: repo } },
    });
  const context = (pr, sha, renderResult = 'success') => {
    const artifactDir = mkdtempSync(path.join(dir, 'artifact-'));
    const ctx = { repo, pr, sha, issueNumbers: [789, 790], runId: '42', artifactDir, renderResult };
    writeFileSync(path.join(artifactDir, 'preview.json'), JSON.stringify(manifest(ctx)));
    for (const entry of views(sha))
      writeFileSync(path.join(artifactDir, previewFilename(sha, entry)), png);
    return ctx;
  };
  return { git, gh, calls, head, files, remoteGit, comments, commentCalls, state, context };
};

test('first publication creates an orphan branch; later heads replace the folder and marker comment', (t) => {
  const f = fixture(t);
  f.state(1, shaA);
  f.state(2, shaA);
  const userComment = { id: 4, user: { login: 'sigee-min' }, body: `${marker}\nUser text` };
  f.comments.set(1, [userComment, { id: 5, user: { login: bot }, body: 'Unrelated bot comment' }]);
  assert.equal(publishPreview(f.context(1, shaA), f), true);
  assert.deepEqual(f.files(), names(1, shaA));
  assert.equal(f.remoteGit('rev-list', '--count', ref).trim(), '1');
  assert.equal(f.remoteGit('log', '-1', '--format=%an', ref).trim(), bot);
  const first = f.comments.get(1).find((entry) => entry.id === 101);
  assert.ok(first.body.startsWith(marker));
  assert.match(first.body, /Feature issues: #789, #790/);
  assert.match(first.body, /actions\/runs\/42/);
  for (const file of names(1, shaA)) assert.ok(first.body.includes(`/pr-previews/${file})`));
  assert.equal(publishPreview(f.context(2, shaA), f), true);
  f.state(1, shaB);
  assert.equal(publishPreview(f.context(1, shaB), f), true);
  assert.deepEqual(f.files(), [...names(1, shaB), ...names(2, shaA)]);
  for (const file of names(1, shaB)) assert.ok(first.body.includes(file));
  assert.equal(f.comments.get(1).length, 3);
  assert.equal(userComment.body, `${marker}\nUser text`);
  assert.equal(f.comments.get(1)[1].body, 'Unrelated bot comment');
  assert.ok(first.body.includes(shaB.slice(0, 12)));
  assert.ok(!first.body.includes(shaA.slice(0, 12)));
  assert.ok(f.commentCalls.at(-1).includes(`repos/${repo}/issues/comments/101`));
  assert.ok(
    f.calls
      .filter((args) => args[0] === 'push')
      .every((args) => !args.some((arg) => arg.startsWith('--force'))),
  );
});

test('non-fast-forward publication refetches and preserves another PR concurrent update', (t) => {
  const f = fixture(t);
  f.state(1, shaA);
  f.state(2, shaB);
  let raced = false;
  const git = (args, options) => {
    if (args[0] === 'push' && !raced) {
      raced = true;
      assert.equal(publishPreview(f.context(2, shaB), f), true);
    }
    return f.git(args, options);
  };
  assert.equal(publishPreview(f.context(1, shaA), { ...f, git }), true);
  assert.ok(raced);
  assert.deepEqual(f.files(), [...names(1, shaA), ...names(2, shaB)]);
  assert.equal(f.remoteGit('rev-list', '--count', ref).trim(), '2');
  assert.equal(f.calls.filter((args) => args[0] === 'push').length, 3);
});

test('publication permits at most three retries and does not comment on a failed push', (t) => {
  const f = fixture(t);
  f.state(1, shaA);
  let attempts = 0;
  const git = (args, options) => {
    if (args[0] === 'push') {
      attempts += 1;
      throw Object.assign(new Error('Rejected push'), { stdout: 'non-fast-forward' });
    }
    return f.git(args, options);
  };
  assert.throws(() => publishPreview(f.context(1, shaA), { ...f, git }), /Rejected push/);
  assert.equal(attempts, 4);
  assert.equal(f.commentCalls.length, 0);
  assert.equal(f.git(['ls-remote', '--heads', 'origin', ref]).trim(), '');
});

test('closed and stale PRs never touch Git or the marker, including staleness before push', (t) => {
  const f = fixture(t);
  for (const [sha, status] of [
    [shaA, 'closed'],
    [shaB, 'open'],
  ]) {
    f.state(1, sha, status);
    const forbidden = () => assert.fail('Stale PR must not touch Git');
    assert.equal(publishPreview(f.context(1, shaA), { ...f, git: forbidden }), false);
  }
  f.state(1, shaA);
  const git = (args, options) => {
    if (args[0] === 'commit-tree') f.state(1, shaB);
    if (args[0] === 'push') assert.fail('Stale PR must not push');
    return f.git(args, options);
  };
  assert.equal(publishPreview(f.context(1, shaA), { ...f, git }), false);
  assert.equal(f.commentCalls.length, 0);
  f.state(1, shaA);
  const gh = (args) => {
    if (args[3]?.includes('/comments?')) f.state(1, shaA, 'closed');
    return f.gh(args);
  };
  assert.equal(publishPreview(f.context(1, shaA, 'failure'), { ...f, gh }), false);
  assert.equal(f.commentCalls.length, 0);
});

test('failed render, missing or untrusted artifacts update only the failure comment', (t) => {
  const f = fixture(t);
  f.state(1, shaA);
  publishPreview(f.context(1, shaA), f);
  const original = f.head();
  f.state(1, shaB);
  const gh = (args) => {
    const result = f.gh(args);
    if (args[1] === 'graphql') result.data.repository.object.isTruncated = true;
    return result;
  };
  assert.equal(publishPreview(f.context(1, shaB), { ...f, gh }), true);
  assert.equal(f.head(), original);
  const failure = f.context(1, shaB, 'failure');
  const wrongManifest = f.context(1, shaB);
  writeFileSync(
    path.join(wrongManifest.artifactDir, 'preview.json'),
    JSON.stringify(manifest({ ...wrongManifest, pr: 2 })),
  );
  const symlink = f.context(1, shaB);
  const file = path.join(symlink.artifactDir, previewFilename(shaB, views(shaB)[0]));
  rmSync(file);
  symlinkSync(path.join(failure.artifactDir, previewFilename(shaB, views(shaB)[0])), file);
  const missing = f.context(1, shaB);
  rmSync(missing.artifactDir, { recursive: true });
  const partial = f.context(1, shaB);
  const partialManifest = manifest(partial);
  partialManifest.views[1].status = 'failed';
  writeFileSync(path.join(partial.artifactDir, 'preview.json'), JSON.stringify(partialManifest));
  const extra = f.context(1, shaB);
  writeFileSync(path.join(extra.artifactDir, 'unexpected.png'), png);
  const forged = f.context(1, shaB);
  writeFileSync(
    path.join(forged.artifactDir, 'preview.json'),
    JSON.stringify({ ...manifest(forged), views: views(shaA) }),
  );
  const invalidPng = f.context(1, shaB);
  writeFileSync(
    path.join(invalidPng.artifactDir, previewFilename(shaB, views(shaB)[0])),
    'not PNG',
  );
  const oversized = f.context(1, shaB);
  truncateSync(
    path.join(oversized.artifactDir, previewFilename(shaB, views(shaB)[0])),
    17 * 1024 * 1024,
  );
  for (const context of [
    failure,
    wrongManifest,
    symlink,
    missing,
    partial,
    invalidPng,
    oversized,
    extra,
    forged,
  ]) {
    const forbidden = () => assert.fail('Failed render must not touch Git');
    assert.equal(publishPreview(context, { ...f, git: forbidden }), true);
    assert.equal(f.head(), original);
    assert.deepEqual(f.files(), names(1, shaA));
    assert.equal(f.comments.get(1).length, 1);
    const body = f.comments.get(1)[0].body;
    assert.match(body, /rendering failed/);
    assert.match(body, /actions\/runs\/42/);
    assert.doesNotMatch(body, /raw\.githubusercontent/);
  }
});

test('cleanup retries an exact-lease conflict without deleting newly published open PRs', (t) => {
  const f = fixture(t);
  f.state(1, shaA);
  f.state(2, shaB);
  publishPreview(f.context(1, shaA), f);
  f.state(1, shaA, 'closed');
  let raced = false;
  const git = (args, options) => {
    if (args[0] === 'push' && !raced) {
      raced = true;
      assert.equal(publishPreview(f.context(2, shaB), f), true);
    }
    return f.git(args, options);
  };
  assert.equal(cleanupPreviews({ repo, pr: 1 }, { ...f, git }), true);
  assert.ok(raced);
  assert.deepEqual(f.files(), names(2, shaB));
  assert.equal(f.remoteGit('rev-list', '--count', ref).trim(), '1');
  assert.equal(
    f.calls.filter(
      (args) => args[0] === 'push' && args.some((arg) => arg.startsWith('--force-with-lease=')),
    ).length,
    2,
  );
});

test('cleanup removes the closed PR and other closed orphans, squashes and preserves open folders', (t) => {
  const f = fixture(t);
  assert.equal(cleanupPreviews({ repo, pr: 1 }, f), false);
  for (const pr of [1, 2, 3]) {
    f.state(pr, shaA);
    publishPreview(f.context(pr, shaA), f);
  }
  f.state(1, shaA, 'closed');
  f.state(2, shaA, 'closed');
  const previous = f.head();
  assert.equal(cleanupPreviews({ repo, pr: 1 }, f), true);
  assert.deepEqual(f.files(), names(3, shaA));
  assert.equal(f.remoteGit('rev-list', '--count', ref).trim(), '1');
  assert.ok(f.calls.some((args) => args.includes(`--force-with-lease=${ref}:${previous}`)));
  const after = f.head();
  assert.equal(cleanupPreviews({ repo, pr: 1 }, f), false);
  assert.equal(f.head(), after);
  f.state(3, shaA, 'closed');
  assert.equal(cleanupPreviews({ repo, pr: 3 }, f), true);
  assert.deepEqual(f.files(), []);
  assert.equal(f.remoteGit('rev-list', '--count', ref).trim(), '1');
});

test('out-of-order CI renders cannot replace a newer head or restore images after close', (t) => {
  const f = fixture(t);
  f.state(1, shaA);
  f.state(2, shaB);
  const late = f.context(1, shaA);
  assert.equal(publishPreview(late, f), true);
  assert.equal(publishPreview(f.context(2, shaB), f), true);
  f.state(1, shaB);
  const current = f.context(1, shaB);
  assert.equal(publishPreview(current, f), true);
  const published = f.head();
  const publishedCommentCount = f.commentCalls.length;
  assert.equal(publishPreview(late, f), false);
  assert.equal(f.head(), published);
  assert.deepEqual(f.files(), [...names(1, shaB), ...names(2, shaB)]);
  assert.equal(f.commentCalls.length, publishedCommentCount);
  f.state(1, shaB, 'closed');
  assert.equal(cleanupPreviews({ repo, pr: 1 }, f), true);
  const cleaned = f.head();
  const commentCount = f.commentCalls.length;
  assert.equal(publishPreview(current, f), false);
  assert.equal(f.head(), cleaned);
  assert.deepEqual(f.files(), names(2, shaB));
  assert.equal(f.commentCalls.length, commentCount);
});
