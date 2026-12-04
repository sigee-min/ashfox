'use strict';

// One authority for showcase media freshness. The committed GIF, poster and
// MP4 files were captured for one renderer fingerprint and one productHash per
// entry. Only a recapture (scripts/showcase/capture.js) may move those inputs;
// a plain reseal must never re-hash stale media under new product hashes.

// The sealed workspace is derived from the showcase sources (scripts/showcase/
// export.js): workspace paths live under showcase/, std paths under library/.
const repoSourcePath = (workspacePath) =>
  workspacePath.startsWith('library/') ? workspacePath : `showcase/${workspacePath}`;

const workspaceSourceDrift = (files, readRepoSource) =>
  files
    .filter((file) => readRepoSource(repoSourcePath(file.path)) !== file.source)
    .map((file) => file.path);

const mediaInputs = (descriptor) => ({
  fingerprint: descriptor?.capture?.fingerprint ?? null,
  entries: new Map(
    (descriptor?.entries ?? []).map((entry) => [
      entry.entryName,
      {
        productHash: entry.productHash,
        media: [
          [entry.artifact, entry.artifactSha256],
          [entry.poster, entry.posterSha256],
          [entry.video?.artifact, entry.video?.sha256],
          ...(entry.motions ?? []).map((motion) => [motion.artifact, motion.sha256]),
        ],
      },
    ]),
  ),
});

const staleMediaReasons = (committed, current) => {
  if (!committed) return ['no sealed showcase descriptor records the captured media'];
  const before = mediaInputs(committed);
  const after = mediaInputs(current);
  const reasons = [];
  if (before.fingerprint !== after.fingerprint) {
    reasons.push(`capture fingerprint ${before.fingerprint} -> ${after.fingerprint}`);
  }
  for (const [entryName, next] of after.entries) {
    const prior = before.entries.get(entryName);
    if (!prior) {
      reasons.push(`${entryName}: no captured media recorded`);
      continue;
    }
    if (prior.productHash !== next.productHash) {
      reasons.push(`${entryName}: productHash ${prior.productHash} -> ${next.productHash}`);
    }
    if (JSON.stringify(prior.media) !== JSON.stringify(next.media)) {
      reasons.push(`${entryName}: media files differ from the recorded capture`);
    }
  }
  return reasons;
};

const RECAPTURE_HINT =
  'recapture with npm run showcase:capture (it re-derives the workspace; verify.js --write cannot reseal media)';

const assertMediaFresh = (committed, current) => {
  const reasons = staleMediaReasons(committed, current);
  if (reasons.length > 0) {
    throw new Error(`showcase: media is stale:\n  ${reasons.join('\n  ')}\n${RECAPTURE_HINT}`);
  }
};

const assertWorkspaceDerived = (files, readRepoSource) => {
  const drift = workspaceSourceDrift(files, readRepoSource);
  if (drift.length > 0) {
    throw new Error(
      `showcase: workspace is stale against its sources:\n  ${drift.join('\n  ')}\n${RECAPTURE_HINT}`,
    );
  }
};

module.exports = Object.freeze({ assertMediaFresh, assertWorkspaceDerived, staleMediaReasons });
