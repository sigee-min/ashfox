import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  previewFilename,
  previewManifest,
  previewShortSha,
  readPages,
  readPr,
  runGh,
  validPreviewNumber,
} from './prPreviewGate.mjs';

const BRANCH_REF = 'refs/heads/pr-previews';
const MARKER = '<!-- ashfox-feature-preview -->';
const BOT = 'github-actions[bot]';
const SHA = /^[a-f0-9]{40}$/u;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PNG_BYTES = 16 * 1024 * 1024;
const PUSH_ATTEMPTS = 4; // Initial push, then at most three non-fast-forward retries.

const runGit = (args, { env, input } = {}) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    input,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      ...env,
      GIT_AUTHOR_NAME: BOT,
      GIT_COMMITTER_NAME: BOT,
      GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
      GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
    },
  });

const prFolder = (pr) => `pr-${pr}`;
const validatePr = (repo, pr) => {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo) || !validPreviewNumber(pr))
    throw new Error('Invalid preview PR');
};

const validateContext = ({ repo, pr, sha, issueNumbers, runId }) => {
  validatePr(repo, pr);
  if (
    !SHA.test(sha) ||
    !/^[1-9]\d*$/u.test(runId) ||
    !Array.isArray(issueNumbers) ||
    !issueNumbers.length ||
    !issueNumbers.every(validPreviewNumber)
  )
    throw new Error('Invalid preview context');
};

const isCurrent = ({ repo, pr, sha }, gh) => {
  const current = readPr(repo, pr, gh);
  return (
    current.state === 'open' && current.head.sha === sha && current.head.repo?.full_name === repo
  );
};

const readBounded = (file, maxBytes) => {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid preview artifact file');
  return readFileSync(file);
};

const readDeclaration = ({ repo, sha }, gh, file) => {
  const [owner, name] = repo.split('/');
  const query = `query($owner:String!, $name:String!, $expression:String!) {
    repository(owner:$owner, name:$name) {
      object(expression:$expression) { ... on Blob { byteSize isTruncated isBinary text } }
    }
  }`;
  const result = gh([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-f',
    `expression=${sha}:${file}`,
  ]);
  const blob = result.data.repository.object;
  if (
    result.errors ||
    blob?.isTruncated !== false ||
    blob.isBinary !== false ||
    typeof blob.text !== 'string' ||
    blob.byteSize !== Buffer.byteLength(blob.text)
  )
    throw new Error('Invalid preview source blob');
  return Buffer.from(blob.text);
};

// Artifacts originate in a job that executes PR code. Accept only canonical filenames,
// a manifest matching the trusted gate output, and bounded regular PNG files. Never
// execute or extract any artifact-provided path into the trusted checkout or Git index.
const readImages = (context, gh) => {
  if (context.renderResult !== 'success') return null;
  try {
    const dir = context.artifactDir;
    if (!lstatSync(dir).isDirectory()) return null;
    const expected = previewManifest(
      context,
      (file) => readDeclaration(context, gh, file),
      'rendered',
    );
    if (readdirSync(dir).length !== expected.views.length + 1) return null;
    const manifest = JSON.parse(readBounded(path.join(dir, 'preview.json'), 4096).toString('utf8'));
    if (!isDeepStrictEqual(manifest, expected)) return null;
    return expected.views.map((entry) => {
      const filename = previewFilename(context.sha, entry);
      const bytes = readBounded(path.join(dir, filename), MAX_PNG_BYTES);
      if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
        throw new Error('Invalid PNG');
      return { filename, bytes, entry };
    });
  } catch {
    return null;
  }
};

const fetchHead = (git) => {
  if (!git(['ls-remote', '--heads', 'origin', BRANCH_REF]).trim()) return null;
  git(['fetch', '--no-tags', 'origin', BRANCH_REF]);
  return git(['rev-parse', 'FETCH_HEAD']).trim();
};

const removeFolder = (git, env, pr) => {
  const files = git(['ls-files', '-z', '--', `${prFolder(pr)}/`], { env });
  if (!files) return false;
  git(['update-index', '--force-remove', '-z', '--stdin'], { env, input: files });
  return true;
};

const addImages = (git, env, pr, images) => {
  for (const { filename, bytes } of images) {
    const blob = git(['hash-object', '-w', '--stdin'], { input: bytes }).trim();
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${prFolder(pr)}/${filename}`], {
      env,
    });
  }
};

const isPushConflict = (error) =>
  /non-fast-forward|fetch first|stale info|cannot lock ref[^\n]*(?:is at|reference already exists)/u.test(
    `${error.stdout ?? ''}\n${error.stderr ?? ''}`,
  );

const pushCommit = (git, head, commit, squash) => {
  const lease = squash ? [`--force-with-lease=${BRANCH_REF}:${head}`] : [];
  git(['push', '--porcelain', ...lease, 'origin', `${commit}:${BRANCH_REF}`]);
};

// Each attempt rebuilds a complete tree from the latest remote head in a private index.
// Publish extends history; cleanup replaces it with one root using an exact lease.
const updateBranch = ({ git, mutate, message, squash = false, current = () => true }) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'ashfox-pr-preview-'));
  const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
  try {
    for (let attempt = 0; attempt < PUSH_ATTEMPTS; attempt += 1) {
      if (!current()) return false;
      const head = fetchHead(git);
      git(['read-tree', head ?? '--empty'], { env });
      if (!mutate(git, env, head)) return false;
      const tree = git(['write-tree'], { env }).trim();
      const parents = head && !squash ? ['-p', head] : [];
      const commit = git(['commit-tree', tree, ...parents, '-m', message]).trim();
      if (!current()) return false;
      try {
        pushCommit(git, head, commit, squash);
        return true;
      } catch (error) {
        if (attempt === PUSH_ATTEMPTS - 1 || !isPushConflict(error)) throw error;
      }
    }
    return false;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

const commentBody = ({ repo, pr, sha, issueNumbers, runId }, images) => {
  const links = images?.map(({ filename, entry }) => {
    const world = path.basename(entry.world, '.ashfox');
    const url = `https://raw.githubusercontent.com/${repo}/pr-previews/${prFolder(pr)}/${filename}`;
    return `![${world} ${entry.view}](${url})`;
  });
  return [
    MARKER,
    '',
    `Showcase preview for \`${previewShortSha(sha)}\`.`,
    `Feature issues: ${issueNumbers.map((number) => `#${number}`).join(', ')}.`,
    `[Render run](https://github.com/${repo}/actions/runs/${runId})`,
    '',
    ...(links ?? [
      'Showcase preview rendering failed. Previously published images were left unchanged.',
    ]),
  ].join('\n');
};

const upsertComment = ({ repo, pr }, body, gh, current) => {
  const comments = readPages(gh, `repos/${repo}/issues/${pr}/comments?per_page=100`);
  const existing = comments.find(
    (comment) => comment.user?.login === BOT && comment.body?.startsWith(MARKER),
  );
  if (!current()) return false;
  if (existing) {
    gh([
      'api',
      '-X',
      'PATCH',
      `repos/${repo}/issues/comments/${existing.id}`,
      '-f',
      `body=${body}`,
    ]);
  } else {
    gh(['api', '-X', 'POST', `repos/${repo}/issues/${pr}/comments`, '-f', `body=${body}`]);
  }
  return true;
};

export const publishPreview = (context, { git = runGit, gh = runGh } = {}) => {
  validateContext(context);
  const current = () => isCurrent(context, gh);
  if (!current()) return false;
  const images = readImages(context, gh);
  if (images) {
    const changed = updateBranch({
      git,
      current,
      message: `Preview for PR #${context.pr}`,
      mutate: (runner, env) => {
        removeFolder(runner, env, context.pr);
        addImages(runner, env, context.pr, images);
        return true;
      },
    });
    if (!changed) return false;
  }
  if (!current()) return false;
  return upsertComment(context, commentBody(context, images), gh, current);
};

const removeClosedFolders = (git, env, head, repo, gh) => {
  if (!head) return false;
  const folders = git(['ls-tree', '-z', '--name-only', head]).split('\0');
  const closed = folders
    .filter((folder) => /^pr-[1-9]\d*$/u.test(folder))
    .map((folder) => Number(folder.slice(3)))
    .filter((pr) => validPreviewNumber(pr) && readPr(repo, pr, gh).state === 'closed');
  return closed.map((pr) => removeFolder(git, env, pr)).some(Boolean);
};

export const cleanupPreviews = ({ repo, pr }, { git = runGit, gh = runGh } = {}) => {
  validatePr(repo, pr);
  return updateBranch({
    git,
    squash: true,
    message: `Clean closed PR previews (#${pr})`,
    mutate: (runner, env, head) => removeClosedFolders(runner, env, head, repo, gh),
  });
};

const main = (command, env) => {
  const context = { repo: env.GITHUB_REPOSITORY, pr: Number(env.PREVIEW_PR) };
  if (command === 'cleanup') return cleanupPreviews(context);
  if (command !== 'publish') throw new Error('Expected publish or cleanup');
  return publishPreview({
    ...context,
    sha: env.PREVIEW_SHA,
    issueNumbers: JSON.parse(env.PREVIEW_ISSUES),
    runId: env.GITHUB_RUN_ID,
    artifactDir: env.PREVIEW_DIR,
    renderResult: env.RENDER_RESULT,
  });
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun)
  console.log(main(process.argv[2], process.env) ? 'Preview updated' : 'Preview unchanged');
