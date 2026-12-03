'use strict';

/**
 * glTF validity gate for the product oracle: every `.glb` the oracle builds,
 * including GLBs inside `.zip` pack artifacts, is run through the Khronos glTF
 * validator before any digest is compared or sealed, so a reseal can never
 * bless spec-invalid output. Errors and warnings both fail unless listed in
 * KNOWN_ISSUES with their exact count; a known issue whose count changes (worse
 * or fixed) also fails so the list is tightened in the same change.
 */
const path = require('node:path');
const { unzipSync } = require('fflate');
const { compareText } = require('../shared');

/** Finding that owns the VFX negative keyframe-time defect (filed with the #27 gate). */
const VFX_NEGATIVE_TIMES = 'gltf-vfx-negative-times';

/** Spec violations present in current products, each with its exact count and owning finding. */
const KNOWN_ISSUES = Object.freeze(
  [
    ['crossbow_bolt', 39],
    ['mortar_shell', 257],
    ['night_torch_fire', 101],
  ].map(([name, count]) =>
    Object.freeze({
      path: `assets/${name}/${name}.glb`,
      code: 'ACCESSOR_ANIMATION_INPUT_NEGATIVE',
      count,
      // VFX GLB export writes negative keyframe times (pre-delay particle tracks).
      finding: VFX_NEGATIVE_TIMES,
    }),
  ),
);

const SEVERITY = Object.freeze({ 0: 'error', 1: 'warning' });

const resolveSibling = (glbPath, uri) =>
  path.posix.normalize(path.posix.join(path.posix.dirname(glbPath), decodeURIComponent(uri)));

/** Expands `.zip` artifacts into `<zip>!/<entry>` files so packed GLBs are validated too. */
const expandArtifacts = (artifacts) =>
  artifacts.flatMap((file) =>
    file.path.endsWith('.zip')
      ? Object.entries(unzipSync(file.bytes))
          .filter(([name]) => !name.endsWith('/'))
          .map(([name, bytes]) => ({ path: `${file.path}!/${name}`, bytes }))
      : [file],
  );

/** Lists every GLB path the gate validates, packed entries included. */
const listGlbPaths = (artifacts) =>
  expandArtifacts(artifacts)
    .map((file) => file.path)
    .filter((file) => file.endsWith('.glb'));

const groupMessages = (glbPath, messages) => {
  const grouped = new Map();
  for (const message of messages) {
    const severity = SEVERITY[message.severity];
    if (!severity) continue;
    const key = `${severity}:${message.code}`;
    const row = grouped.get(key);
    if (row) row.count += 1;
    else
      grouped.set(key, {
        path: glbPath,
        code: message.code,
        severity,
        count: 1,
        sample: `${message.pointer ?? ''} ${message.message}`.trim(),
      });
  }
  return [...grouped.values()];
};

/** Validates every GLB artifact; returns sorted `{ path, code, severity, count, sample }` rows. */
const validateGlbArtifacts = async (artifacts, validator) => {
  const files = expandArtifacts(artifacts);
  const byPath = new Map(files.map((file) => [file.path, file.bytes]));
  const rows = [];
  for (const file of files.filter((item) => item.path.endsWith('.glb'))) {
    const report = await validator.validateBytes(file.bytes, {
      uri: file.path,
      maxIssues: 0,
      externalResourceFunction: async (uri) => {
        const target = resolveSibling(file.path, uri);
        if (!byPath.has(target)) throw new Error(`missing external resource ${target}`);
        return byPath.get(target);
      },
    });
    rows.push(...groupMessages(file.path, report.issues.messages));
  }
  return rows.sort((a, b) => compareText(a.path, b.path) || compareText(a.code, b.code));
};

/** Splits validator rows against the known-issue list into failures and drifted entries. */
const gateIssues = (rows, known = KNOWN_ISSUES) => {
  const match = (row, item) => item.path === row.path && item.code === row.code;
  const failures = rows.filter((row) => !known.some((item) => match(row, item)));
  const stale = known
    .map((item) => ({ ...item, observed: rows.find((row) => match(row, item))?.count ?? 0 }))
    .filter((item) => item.observed !== item.count);
  return { failures, stale };
};

const formatGateReport = ({ failures, stale }) => [
  ...failures.map(
    (row) => `${row.path}: ${row.severity} ${row.code} x${row.count} (${row.sample})`,
  ),
  ...stale.map(
    (item) =>
      `${item.path}: known issue ${item.code} (finding ${item.finding}) expected ` +
      `x${item.count}, observed x${item.observed}; ` +
      (item.observed > item.count ? 'the defect grew' : 'tighten or remove the KNOWN_ISSUES entry'),
  ),
];

module.exports = Object.freeze({
  KNOWN_ISSUES,
  formatGateReport,
  gateIssues,
  listGlbPaths,
  validateGlbArtifacts,
});
