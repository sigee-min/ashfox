import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CANONICAL_WORKSPACE_RELATIVE_PATH = 'assets/workspaces/shared-creatures.ashfoxworkspace';
const EXPECTED_ENTRIES = ['models/griffin_boss', 'models/red_fox', 'models/goblin_raider'];
const SHOWCASE_SLUG = { griffin_boss: 'griffin', red_fox: 'fox', goblin_raider: 'goblin' };
const SHOWCASE_ENTRY_KEYS = [
  'packageName',
  'entryName',
  'closureHash',
  'buildKey',
  'productHash',
  'artifact',
  'poster',
  'artifactSha256',
  'posterSha256',
  'detailEnergy',
  'foregroundRatio',
  'byteLength',
  'frameCount',
  'eventCount',
  'motions',
  'video',
];

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const assertExactKeys = (value, keys, label) => {
  if (!isRecord(value)) throw new Error(`${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.join('|') !== expected.join('|')) {
    throw new Error(`${label} must contain exactly ${expected.join(', ')}.`);
  }
};

const requiredString = (value, label) => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
};

const requiredInteger = (value, label) => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
};

const requiredDigest = (value, label) => {
  const digest = requiredString(value, label);
  if (!/^sha256:[0-9a-f]{64}$/u.test(digest)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest.`);
  }
  return digest;
};

const localMediaName = (value, extension, label) => {
  const fileName = requiredString(value, label);
  if (
    path.basename(fileName) !== fileName ||
    !/^[a-z0-9][a-z0-9_-]*\.[a-z0-9]+$/u.test(fileName) ||
    path.extname(fileName) !== extension
  ) {
    throw new Error(`${label} must name one local ${extension} file.`);
  }
  return fileName;
};

const digestBytes = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const validateShowcaseWorkspace = (workspace) => {
  assertExactKeys(workspace, ['path', 'sha256', 'workspaceHash'], 'Showcase workspace');
  if (workspace.path !== CANONICAL_WORKSPACE_RELATIVE_PATH) {
    throw new Error('Showcase manifest must reference the canonical workspace.');
  }
  const workspaceDigest = requiredDigest(workspace.sha256, 'Showcase workspace sha256');
  requiredDigest(workspace.workspaceHash, 'Showcase workspace workspaceHash');
  return workspaceDigest;
};

const validateShowcaseCapture = (capture) => {
  assertExactKeys(
    capture,
    ['fingerprint', 'environment', 'camera', 'width', 'height', 'fps'],
    'Showcase capture',
  );
  if (
    capture.environment !== 'studio' ||
    capture.camera !== 'perspective' ||
    capture.width !== 640 ||
    capture.height !== 360 ||
    capture.fps !== 10
  ) {
    throw new Error('Showcase capture settings do not match the public contract.');
  }
  requiredString(capture.fingerprint, 'Showcase capture fingerprint');
};

const parseShowcaseMotion = (motion, label) => {
  assertExactKeys(
    motion,
    ['name', 'duration', 'artifact', 'sha256', 'byteLength'],
    `${label} motion`,
  );
  if (
    !/^[a-z_]+$/u.test(motion.name) ||
    !Number.isFinite(motion.duration) ||
    motion.duration <= 0
  ) {
    throw new Error('Invalid motion identity');
  }
  return {
    name: motion.name,
    duration: motion.duration,
    artifact: localMediaName(motion.artifact, '.mp4', `${label} motion artifact`),
    sha256: requiredDigest(motion.sha256, `${label} motion sha256`),
    byteLength: requiredInteger(motion.byteLength, `${label} motion byteLength`),
  };
};

const parseShowcaseEntry = (entry, index) => {
  const label = `Showcase entry ${index}`;
  assertExactKeys(entry, SHOWCASE_ENTRY_KEYS, label);
  const packageName = requiredString(entry.packageName, `${label} packageName`);
  const entryName = requiredString(entry.entryName, `${label} entryName`);
  if (`${packageName}/${entryName}` !== EXPECTED_ENTRIES[index]) {
    throw new Error(`${label} is not in canonical Griffin/Fox/Goblin order.`);
  }
  assertExactKeys(entry.video, ['artifact', 'sha256', 'byteLength'], `${label} video`);
  return {
    video: {
      artifact: localMediaName(entry.video.artifact, '.mp4', `${label} video artifact`),
      sha256: requiredDigest(entry.video.sha256, `${label} video sha256`),
      byteLength: requiredInteger(entry.video.byteLength, `${label} video byteLength`),
    },
    motions: entry.motions.map((motion) => parseShowcaseMotion(motion, label)),
    packageName,
    entryName,
    closureHash: requiredDigest(entry.closureHash, `${label} closureHash`),
    buildKey: requiredDigest(entry.buildKey, `${label} buildKey`),
    productHash: requiredDigest(entry.productHash, `${label} productHash`),
    artifact: localMediaName(entry.artifact, '.gif', `${label} artifact`),
    poster: localMediaName(entry.poster, '.png', `${label} poster`),
    artifactSha256: requiredDigest(entry.artifactSha256, `${label} artifactSha256`),
    posterSha256: requiredDigest(entry.posterSha256, `${label} posterSha256`),
    detailEnergy: Number.isFinite(entry.detailEnergy) ? entry.detailEnergy : 0,
    foregroundRatio: Number.isFinite(entry.foregroundRatio) ? entry.foregroundRatio : 0,
    byteLength: requiredInteger(entry.byteLength, `${label} byteLength`),
    frameCount: requiredInteger(entry.frameCount, `${label} frameCount`),
    eventCount: requiredInteger(entry.eventCount, `${label} eventCount`),
  };
};

const readShowcase = async ({ showcaseManifestPath, canonicalWorkspacePath }) => {
  const manifest = JSON.parse(await readFile(showcaseManifestPath, 'utf8'));
  assertExactKeys(
    manifest,
    ['format', 'version', 'workspace', 'capture', 'entries'],
    'Showcase manifest',
  );
  if (manifest.format !== 'ashfox-showcase' || manifest.version !== 1) {
    throw new Error('Showcase manifest must use ashfox-showcase version 1.');
  }
  const workspaceDigest = validateShowcaseWorkspace(manifest.workspace);
  validateShowcaseCapture(manifest.capture);
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error('Showcase manifest must declare generated entries.');
  }
  const entries = manifest.entries.map((entry, index) => parseShowcaseEntry(entry, index));
  const workspaceBytes = await readFile(canonicalWorkspacePath);
  if (digestBytes(workspaceBytes) !== workspaceDigest) {
    throw new Error('Showcase workspace digest is stale. Regenerate its media.');
  }
  return { capture: manifest.capture, entries };
};

const hashedShowcaseMedia = async ({
  showcaseRoot,
  outputRoot,
  fileName,
  expectedDigest,
  byteLength,
}) => {
  const bytes = await readFile(path.join(showcaseRoot, fileName));
  const digest = digestBytes(bytes);
  if (digest !== expectedDigest) {
    throw new Error(`Showcase media digest is stale: ${fileName}`);
  }
  if (byteLength !== undefined && bytes.byteLength !== byteLength) {
    throw new Error(`Showcase media byte length is stale: ${fileName}`);
  }
  const extension = path.extname(fileName);
  const name = path.basename(fileName, extension);
  const outputName = `${name}-${digest.slice('sha256:'.length, 19)}${extension}`;
  await writeFile(path.join(outputRoot, 'media', 'showcase', outputName), bytes);
  return `/media/showcase/${outputName}`;
};

export const prepareShowcase = async ({
  repoRoot,
  showcaseRoot,
  showcaseManifestPath,
  canonicalWorkspacePath,
  outputRoot,
}) => {
  const generatedShowcase = await readShowcase({ showcaseManifestPath, canonicalWorkspacePath });
  const hashMedia = (fileName, expectedDigest, byteLength) =>
    hashedShowcaseMedia({ showcaseRoot, outputRoot, fileName, expectedDigest, byteLength });
  const showcase = {
    capture: generatedShowcase.capture,
    entries: await Promise.all(
      generatedShowcase.entries.map(async (entry) => {
        const slug = SHOWCASE_SLUG[entry.entryName] || entry.entryName;
        return {
          glbHref: `/showcase/${slug}.glb`,
          motions: await Promise.all(
            entry.motions.map(async (motion) => ({
              name: motion.name,
              duration: motion.duration,
              src: await hashMedia(motion.artifact, motion.sha256, motion.byteLength),
            })),
          ),
          packageName: entry.packageName,
          entryName: entry.entryName,
          replayVideoSrc: await hashMedia(
            entry.video.artifact,
            entry.video.sha256,
            entry.video.byteLength,
          ),
          replaySrc: await hashMedia(entry.artifact, entry.artifactSha256, entry.byteLength),
          posterSrc: await hashMedia(entry.poster, entry.posterSha256),
        };
      }),
    ),
  };
  for (const entry of generatedShowcase.entries) {
    const slug = SHOWCASE_SLUG[entry.entryName] || entry.entryName;
    await cp(
      path.join(repoRoot, `assets/exports/${slug}/${slug}.glb`),
      path.join(outputRoot, `showcase/${slug}.glb`),
    );
  }
  return showcase;
};

// Publish source showcase without generated output or internal model snapshots.
export const copyNativeSources = async (repoRoot, outputRoot, relative) => {
  for (const entry of await readdir(path.join(repoRoot, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (
      entry.isDirectory() &&
      !['dist', 'build', 'exports', '.ashfox', '.ashfox-cache', 'node_modules'].includes(entry.name)
    ) {
      await copyNativeSources(repoRoot, outputRoot, child);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ashfox') || entry.name === '.ashfoxworkspace')
    ) {
      const destination = path.join(outputRoot, child);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(repoRoot, child), destination);
    }
  }
};
