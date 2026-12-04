'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { compareText } = require('../../shared');
const { assertMediaFresh, assertWorkspaceDerived } = require('../freshness');
const {
  BUILD_CAPTURE_FPS,
  GIF_CAPTURE_HEIGHT,
  GIF_CAPTURE_WIDTH,
  createBuildCapturePlan,
  openAssetProject,
  readWorkspaceFile,
  writeWorkspaceFile,
} = require('./engine');
const { assertVisualMetricsFloor, inspectGif, measurePosterMetrics } = require('./media');
const {
  CREATED_AT,
  DESCRIPTOR_PATH,
  EXPECTED_SELECTORS,
  GIF_AGGREGATE_LIMIT,
  GIF_LIMIT,
  ROOT,
  SHOWCASE_PATH,
  WORKSPACE_PATH,
  WORKSPACE_RELATIVE_PATH,
  fail,
  relativePath,
  requireBytes,
  selectorKey,
  sha256,
} = require('./shared');

const CAPTURE_SOURCE_ROOTS = Object.freeze(['apps/cli/src/observe', 'packages/render-core/src']);
const CAPTURE_SOURCE_FILES = Object.freeze([
  'packages/render-core/package.json',
  'apps/cli/package.json',
  'scripts/showcase/capture.js',
]);

const walkCaptureSources = (directory) => {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkCaptureSources(target));
    else if (entry.isFile() && /\.tsx?$/u.test(entry.name)) files.push(target);
  }
  return files;
};

const captureFingerprint = () => {
  const files = [
    ...CAPTURE_SOURCE_ROOTS.flatMap((root) => walkCaptureSources(path.join(ROOT, root))),
    ...CAPTURE_SOURCE_FILES.map((file) => path.join(ROOT, file)),
  ].sort((left, right) => compareText(relativePath(left), relativePath(right)));
  const digest = createHash('sha256');
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    digest.update(relativePath(file));
    digest.update('\0');
    digest.update(String(bytes.byteLength));
    digest.update('\0');
    digest.update(bytes);
    digest.update('\0');
  }
  return `sha256:${digest.digest('hex')}`;
};

const loadCommittedFloors = () => {
  if (!fs.existsSync(DESCRIPTOR_PATH)) return new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(DESCRIPTOR_PATH, 'utf8'));
    const floors = new Map();
    for (const entry of parsed.entries ?? []) {
      if (typeof entry?.entryName === 'string') floors.set(entry.entryName, entry);
    }
    return floors;
  } catch {
    return new Map();
  }
};

const assertExactSelectors = (workspace) => {
  const selectors = workspace.manifest.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => ({
      packageName: pkg.name,
      entryName: entry.name,
    })),
  );
  const keys = selectors.map(selectorKey);
  if (new Set(keys).size !== keys.length) fail('workspace has duplicate entries');
  const expected = EXPECTED_SELECTORS.map(selectorKey);
  if (keys.length !== expected.length || expected.some((key) => !keys.includes(key))) {
    fail(`workspace entries must be exactly ${expected.join(', ')}`);
  }
};

const openProject = (workspace, selector) => {
  const opened = openAssetProject({
    workspace,
    entry: { packageName: selector.packageName, entryName: selector.entryName },
    identity: {
      id: `showcase-${selector.entryName}`,
      revision: 'showcase-0001',
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
  });
  if (!opened.ok) {
    fail(
      `${selectorKey(selector)} cannot compile: ` +
        (opened.diagnostics[0]?.message ?? 'unknown diagnostic'),
    );
  }
  return opened.project;
};

const assertMediaInventory = (workspace) => {
  const expected = new Set(
    EXPECTED_SELECTORS.flatMap(({ entryName, slug }) => [
      `${slug}-build-replay.gif`,
      `${slug}-build-replay.mp4`,
      `${slug}-poster.png`,
      ...Object.values(
        openProject(
          workspace,
          EXPECTED_SELECTORS.find((selector) => selector.entryName === entryName),
        ).document.animations,
      ).map((clip) => `${slug}-${clip.name}.mp4`),
    ]),
  );
  const actual = fs
    .readdirSync(SHOWCASE_PATH, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:gif|png|mp4)$/iu.test(entry.name))
    .map((entry) => entry.name);
  const orphan = actual.find((name) => !expected.has(name));
  if (orphan) fail(`orphan media file: ${orphan}`);
  const missing = [...expected].find((name) => !actual.includes(name));
  if (missing) fail(`missing media file: ${missing}`);
};

const readValidatedWorkspace = () => {
  if (GIF_CAPTURE_WIDTH !== 640 || GIF_CAPTURE_HEIGHT !== 360 || BUILD_CAPTURE_FPS !== 10) {
    fail('capture contract must remain 640x360 at 10 fps');
  }
  const workspaceBytes = requireBytes(WORKSPACE_PATH, 'canonical workspace');
  const read = readWorkspaceFile(workspaceBytes);
  if (!read.ok) {
    fail(`workspace is invalid: ${read.diagnostics[0]?.message ?? 'unknown diagnostic'}`);
  }
  const written = writeWorkspaceFile(read.workspace);
  if (!written.ok || !Buffer.from(written.source, 'utf8').equals(workspaceBytes)) {
    fail('workspace bytes are not canonical');
  }
  assertWorkspaceDerived(read.workspace.files, (repoPath) => {
    const file = path.join(ROOT, repoPath);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  });
  assertExactSelectors(read.workspace);
  assertMediaInventory(read.workspace);
  return { workspace: read.workspace, workspaceBytes };
};

const buildMotionDescriptors = (selector, animations) =>
  Object.values(animations).map((clip) => {
    const file = `${selector.slug}-${clip.name}.mp4`;
    const bytes = requireBytes(path.join(SHOWCASE_PATH, file), 'motion movie');
    if (bytes.subarray(4, 8).toString('ascii') !== 'ftyp' || bytes.length > 2 * 1024 * 1024) {
      fail(`Invalid or oversized movie: ${file}`);
    }
    return {
      name: clip.name,
      duration: clip.durationSeconds,
      artifact: file,
      sha256: sha256(bytes),
      byteLength: bytes.length,
    };
  });

const buildEntryDescriptor = (workspace, selector, floors) => {
  const project = openProject(workspace, selector);
  const plan = createBuildCapturePlan(project.document);
  const artifact = `${selector.slug}-build-replay.gif`;
  const poster = `${selector.slug}-poster.png`;
  const videoFile = `${selector.slug}-build-replay.mp4`;
  const videoBytes = requireBytes(path.join(SHOWCASE_PATH, videoFile), 'build movie');
  if (
    videoBytes.subarray(4, 8).toString('ascii') !== 'ftyp' ||
    videoBytes.length > 2 * 1024 * 1024
  ) {
    fail(`Invalid build movie: ${videoFile}`);
  }
  const gifBytes = requireBytes(path.join(SHOWCASE_PATH, artifact), 'GIF');
  const pngBytes = requireBytes(path.join(SHOWCASE_PATH, poster), 'poster');
  if (gifBytes.byteLength > GIF_LIMIT) fail(`${artifact} exceeds 8 MiB`);
  const gif = inspectGif(gifBytes, artifact);
  const png = measurePosterMetrics(pngBytes, poster);
  if (
    gif.width !== GIF_CAPTURE_WIDTH ||
    gif.height !== GIF_CAPTURE_HEIGHT ||
    png.width !== GIF_CAPTURE_WIDTH ||
    png.height !== GIF_CAPTURE_HEIGHT
  ) {
    fail(`${selector.entryName} media must be 640x360`);
  }
  if (gif.frameCount !== plan.frames.length) {
    fail(`${artifact} has ${gif.frameCount} frames, expected ${plan.frames.length}`);
  }
  assertVisualMetricsFloor(selector.entryName, png, floors);
  return {
    video: { artifact: videoFile, sha256: sha256(videoBytes), byteLength: videoBytes.length },
    motions: buildMotionDescriptors(selector, project.document.animations),
    packageName: selector.packageName,
    entryName: selector.entryName,
    closureHash: project.build.closureHash,
    buildKey: project.build.buildKey,
    productHash: project.build.productHash,
    artifact,
    poster,
    artifactSha256: sha256(gifBytes),
    posterSha256: sha256(pngBytes),
    detailEnergy: png.detailEnergy,
    foregroundRatio: png.foregroundRatio,
    byteLength: gifBytes.byteLength,
    frameCount: plan.frames.length,
    eventCount: plan.events.length,
  };
};

// acceptFloorDrop names entries whose recapture the author reviewed and accepted
// below the committed detail floor (capture.js --accept-floor-drop=<entry,...>).
const createDescriptor = ({ acceptFloorDrop = [] } = {}) => {
  const floors = loadCommittedFloors();
  for (const entryName of acceptFloorDrop) {
    if (!floors.delete(entryName)) fail(`--accept-floor-drop names unknown entry ${entryName}`);
    console.warn(`showcase: ${entryName} visual floor reset by --accept-floor-drop`);
  }
  const { workspace, workspaceBytes } = readValidatedWorkspace();
  const entries = EXPECTED_SELECTORS.map((selector) =>
    buildEntryDescriptor(workspace, selector, floors),
  );
  const aggregateGifBytes = entries.reduce((sum, entry) => sum + entry.byteLength, 0);
  if (aggregateGifBytes > GIF_AGGREGATE_LIMIT) {
    fail('GIF replay set exceeds 16 MiB');
  }
  return {
    format: 'ashfox-showcase',
    version: 1,
    workspace: {
      path: WORKSPACE_RELATIVE_PATH,
      sha256: sha256(workspaceBytes),
      workspaceHash: openProject(workspace, EXPECTED_SELECTORS[0]).build.workspaceHash,
    },
    capture: {
      fingerprint: captureFingerprint(),
      environment: 'studio',
      camera: 'perspective',
      width: GIF_CAPTURE_WIDTH,
      height: GIF_CAPTURE_HEIGHT,
      fps: BUILD_CAPTURE_FPS,
    },
    entries,
  };
};

const atomicWrite = (file, source) => {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, source, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
};

const readCommittedDescriptor = () =>
  fs.existsSync(DESCRIPTOR_PATH) ? JSON.parse(fs.readFileSync(DESCRIPTOR_PATH, 'utf8')) : null;

// Only capture.js passes recaptured: true, right after it rewrote every media file.
const sealDescriptor = ({ recaptured, acceptFloorDrop = [] }) => {
  if (!recaptured && acceptFloorDrop.length > 0) fail('only a recapture may reset visual floors');
  const descriptor = createDescriptor({ acceptFloorDrop });
  if (!recaptured) assertMediaFresh(readCommittedDescriptor(), descriptor);
  atomicWrite(DESCRIPTOR_PATH, `${JSON.stringify(descriptor, null, 2)}\n`);
  console.log(`showcase descriptor sealed: ${relativePath(DESCRIPTOR_PATH)}`);
};

module.exports = Object.freeze({
  createDescriptor,
  sealDescriptor,
});
