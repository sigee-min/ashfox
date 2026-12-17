import assert from 'node:assert/strict';
import {
  bakeModelCrowdBat,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  rasterizeTexture,
  type ProjectDocument,
} from '../../src';
import { ProjectExportError } from '../../src/export/contract';
import { planCrowdBatLayout } from '../../src/export/targets/gltf/animation/crowdLayout';
import { gltfValidationTarget, validateExportTarget } from '../../src/export/pipeline/validate';
import type { AssetProject } from '../../src/project/asset';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { registerTest } from '../support/pending';
import { exportProject } from './fixture';

const MAX_AXIS = 16_384;
const MAX_BYTES = 64 * 1024 * 1024;
const CROWD_FPS = 60;

const crowdProject = (durations: readonly number[]): AssetProject => {
  const names = durations.map((_, index) => `clip_${index}`);
  const motions = durations.map(
    (seconds, index) => `motion ${names[index]} : CreatureRig {
    duration = ${seconds}s; fps = 1; loop = once; rest_relative = true;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key ${seconds}s = (0deg, ${30 * (index + 1)}deg, 0deg) linear;
    }
  }`,
  );
  const source = VALID_ASSET_SOURCE.replace(
    'settings { density = 16; forward = north; }',
    `${motions.join('\n')}
  settings { density = 16; forward = north; crowd = true; crowd_fps = ${CROWD_FPS}; }
  motions = [${names.join(', ')}];`,
  );
  return exportProject(source, 'crowd-budget');
};

const withClipDuration = (
  document: ProjectDocument,
  name: string,
  durationSeconds: number,
): ProjectDocument => ({
  ...document,
  animations: Object.fromEntries(
    Object.entries(document.animations).map(([id, clip]) => [
      id,
      clip.name === name ? { ...clip, durationSeconds } : clip,
    ]),
  ),
});

const rejectsAt =
  (path: string, message: RegExp) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof ProjectExportError, String(error));
    assert.equal(error.findings.length, 1);
    const finding = error.findings[0]!;
    assert.equal(finding.code, 'format.unsupported_data');
    assert.equal(finding.severity, 'error');
    assert.equal(finding.path, path);
    assert.match(finding.message, message);
    assert.ok(finding.fix);
    assert.ok(error.message.length < 400, 'The diagnostic stays bounded.');
    return true;
  };

// Four clips fill the row budget exactly: 273 s * 60 FPS + one closing frame per clip.
const largest = crowdProject([100, 100, 72, 1]);
const largestDocument = largest.document;
const clips = Object.values(largestDocument.animations).sort((a, b) => (a.name < b.name ? -1 : 1));
const lastClip = clips.at(-1)!;
const lastPath = `animations.${lastClip.id}.durationSeconds`;

// 1. The largest accepted BAT bakes every row; one more frame is rejected.
{
  const bat = bakeModelCrowdBat(largestDocument);
  assert.ok(bat);
  assert.equal(bat.metadata.height, MAX_AXIS);
  assert.equal(bat.binary.byteLength, bat.metadata.width * MAX_AXIS * 8);
  const last = bat.metadata.clips[lastClip.name]!;
  assert.equal(last.startRow + last.frameCount, MAX_AXIS);
  const rowBytes = bat.metadata.width * 8;
  assert.ok(
    bat.binary.subarray((MAX_AXIS - 1) * rowBytes).some((byte) => byte !== 0),
    'The final row is sampled.',
  );

  const oneFrameOver = withClipDuration(largestDocument, lastClip.name, 1 + 1 / CROWD_FPS);
  assert.throws(() => bakeModelCrowdBat(oneFrameOver), rejectsAt(lastPath, /16384 total frame/));
}

// 2. Duration, FPS, and clip-count overflow all fail at the first clip outside the budget.
{
  for (const seconds of [10_000, 1e300, Number.MAX_VALUE, Number.POSITIVE_INFINITY, Number.NaN]) {
    const oversized = withClipDuration(largestDocument, lastClip.name, seconds);
    assert.throws(() => bakeModelCrowdBat(oversized), rejectsAt(lastPath, /at 60 FPS/));
  }
  assert.throws(
    () => bakeModelCrowdBat(largestDocument, undefined, { fps: 120 }),
    rejectsAt(`animations.${clips[1]!.id}.durationSeconds`, /at 120 FPS/),
  );
  const still = { ...lastClip, durationSeconds: 0 };
  const stills = Array.from({ length: MAX_AXIS }, () => still);
  assert.equal(planCrowdBatLayout(stills, 30, 2).height, MAX_AXIS);
  assert.throws(
    () => planCrowdBatLayout([...stills, still], 30, 2),
    rejectsAt(lastPath, /16384 total frame/),
  );
}

// 3. Wide skins reach the byte budget before the row limit, then the texture width limit.
{
  const boneCount = 171;
  const rowBytes = boneCount * 3 * 8;
  const maxRows = Math.floor(MAX_BYTES / rowBytes);
  assert.ok(maxRows < MAX_AXIS);
  const split = (rows: number) => [
    { ...lastClip, durationSeconds: 99 },
    { ...lastClip, durationSeconds: rows - 100 - 1 },
  ];
  const layout = planCrowdBatLayout(split(maxRows), 1, boneCount);
  assert.equal(layout.height, maxRows);
  assert.equal(layout.byteLength, maxRows * rowBytes);
  assert.ok(layout.byteLength <= MAX_BYTES && layout.byteLength + rowBytes > MAX_BYTES);
  assert.throws(
    () => planCrowdBatLayout(split(maxRows + 1), 1, boneCount),
    rejectsAt(lastPath, /16352 total frame rows for 171 skin joints.*67108864 bytes/),
  );

  const panelRows = Math.floor(((MAX_AXIS - 1) * 6) / 7);
  const panels = [{ ...lastClip, durationSeconds: panelRows - 1 }];
  assert.equal(planCrowdBatLayout(panels, 1, 2, 1).height, MAX_AXIS);
  assert.throws(
    () => planCrowdBatLayout([{ ...lastClip, durationSeconds: panelRows }], 1, 2, 1),
    ProjectExportError,
  );

  const still = [{ ...lastClip, durationSeconds: 0 }];
  assert.equal(planCrowdBatLayout(still, 30, 5461).width, 16_383);
  assert.throws(
    () => planCrowdBatLayout(still, 30, 5462),
    rejectsAt('scene.nodes', /5462 skin joints exceeds 16384 texels/),
  );
}

// 4. Authored source reaches the same boundary through the production export.
const exportGlb = (project: AssetProject) =>
  exportProductionProjectResolved(
    project,
    { target: 'glb', modelPath: 'wolf' },
    {
      resolveBlob: async (ref) => {
        const texture = Object.values(project.document.textures).find(
          (candidate) => candidate.source.key === ref.key,
        );
        return texture
          ? {
              bytes: encodeCanonicalPng(rasterizeTexture(project.document, texture)),
              contentType: 'image/png',
            }
          : null;
      },
    },
  );

const run = async (): Promise<void> => {
  const bundle = await exportGlb(largest);
  assert.ok(bundle.files.some((file) => file.path === 'wolf.bat.bin'));
  await assert.rejects(
    exportGlb(crowdProject([100, 100, 72, 2])),
    rejectsAt(lastPath, /16384 total frame/),
  );
  console.log('crowd BAT row, byte, and width budgets reject before allocation');
};
registerTest(run());

// Crowd export target validation preserves crowd and crowdFps settings.
{
  const crowdSrc = VALID_ASSET_SOURCE.replace(
    'settings { density = 16; forward = north; }',
    'settings { density = 16; forward = north; crowd = true; crowd_fps = 24; }',
  );
  assert.notEqual(crowdSrc, VALID_ASSET_SOURCE);
  const { document } = validateExportTarget(
    exportProject(crowdSrc, 'crowd-export').document,
    { target: 'glb', modelPath: 'crowd' },
    gltfValidationTarget,
  ).validation;
  assert.equal(document.settings.crowd, true);
  assert.equal(document.settings.crowdFps, 24);
}

// Unrelated visible roots are visited during setup only, regardless of sample count.
{
  const doc = crowdProject([1]).document;
  const leaf = Object.values(doc.scene.nodes).find((n) => n.kind === 'cube')!;
  for (const size of [1024, 2048]) {
    let visits = 0;
    const nodes = { ...doc.scene.nodes };
    const roots = [...doc.scene.roots];
    for (let i = 0; i < size; i++) {
      const id = 'leaf_' + i;
      nodes[id] = {
        ...leaf,
        id,
        get parentId() {
          visits++;
          return null;
        },
      };
      roots.push(id);
    }
    const scene = { ...doc.scene, nodes, roots };
    const bake = (fps: number) => {
      visits = 0;
      const bat = bakeModelCrowdBat({ ...doc, scene }, undefined, { fps })!;
      assert.equal(bat.metadata.height, fps + 1);
      return visits;
    };
    const setup = bake(1);
    assert.ok(setup >= size);
    assert.equal(bake(120), setup);
  }
}
