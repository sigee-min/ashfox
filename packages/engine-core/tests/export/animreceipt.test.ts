import assert from 'node:assert/strict';

import { encodeCanonicalPng, rasterizeTexture } from '../../src';
import * as exportAnalysis from '../../src/animation/capability/exportAnalysis';
import * as projectCapability from '../../src/animation/capability/project';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import type { AnimationExportTarget } from '../../src/animation/capability/types';
import { createExportAdaptationReceipt } from '../../src/export/adaptations/receipt';
import { adaptProjectForExport, type ExportAdaptedDocument } from '../../src/export/adapter';
import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
import {
  validateAssetProjectExportTarget,
  validateExportTarget,
} from '../../src/export/pipeline/validate';
import type { AnimationClip, ProjectDocument } from '../../src/model';
import type { AssetProject } from '../../src/project/asset';
import type { ExportAdapterInput } from '../../src/project/exportInput';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

declare global {
  var __ashfoxEngineTestPromises: Promise<void>[] | undefined;
}

const buildSealedMultiClipProject = (): AssetProject => {
  const source = VALID_ASSET_SOURCE.replace(
    'settings { density = 16; forward = north; }',
    `motion beta_walk for CreatureRig {
    duration = 1s; fps = 10; loop = loop; rest_relative = true;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (0deg, 45deg, 0deg) linear;
    }
    cue 0.4s sound "step" at root;
    cue 0.6s event "strike";
  }
  motion alpha_idle for CreatureRig {
    duration = 1s; fps = 10; loop = loop; rest_relative = true;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (0deg, 30deg, 0deg) linear;
    }
    cue 0.4s sound "breathe" at root;
    cue 0.6s event "blink";
  }
  settings { density = 16; forward = north; }
  motions = [beta_walk, alpha_idle];`,
  );
  return exportProject(source, 'anim-receipt-regression');
};

const buildSyntheticMultiClipDocument = (base: ProjectDocument): ProjectDocument => {
  const document = structuredClone(base);
  const makeClip = (id: string, triggerId: string): AnimationClip => ({
    id,
    name: id,
    durationSeconds: 1,
    fps: 10,
    loop: 'loop',
    startDelay: { kind: 'molang', source: '0.25' },
    blendWeight: 0.5,
    channels: {
      rotate: {
        id: 'rotate',
        targetNodeId: 'root',
        property: 'rotation',
        rotationSpace: 'bone',
        keys: [
          { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'k1', timeSeconds: 0.5, value: [0, 45, 0], interpolation: 'linear' },
        ],
      },
    },
    triggers: {
      [triggerId]: {
        id: triggerId,
        type: 'sound',
        keys: [{ id: 't0', timeSeconds: 0.2, value: { effect: 'step' } }],
      },
    },
    cues: [
      { kind: 'sound', time: 0.4, name: 'step', anchor: 'root' },
      { kind: 'event', time: 0.6, name: 'strike' },
    ],
  });

  // Insert out of sorted order to verify deterministic clip ordering.
  document.animations = {
    beta_walk: makeClip('beta_walk', 'sound_walk'),
    alpha_idle: makeClip('alpha_idle', 'sound_idle'),
  };
  return document;
};

const wrapClipsWithPropertyCounters = (
  document: ProjectDocument,
): {
  document: ProjectDocument;
  reads: Record<string, { cues: number; startDelay: number }>;
} => {
  const reads: Record<string, { cues: number; startDelay: number }> = {};
  const animations: Record<string, AnimationClip> = {};
  for (const [clipId, clip] of Object.entries(document.animations)) {
    const counter = { cues: 0, startDelay: 0 };
    reads[clipId] = counter;
    animations[clipId] = new Proxy(clip, {
      get(target, prop, receiver) {
        if (prop === 'cues') counter.cues += 1;
        if (prop === 'startDelay') counter.startDelay += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  return { document: { ...document, animations }, reads };
};

const project = buildSealedMultiClipProject();
const syntheticDocument = buildSyntheticMultiClipDocument(project.document);

// 1. Per-clip adaptation computation runs once per clip in analyzeProjectAnimationCapabilities.
for (const targetId of [
  'gltf.2',
  'minecraft.bedrock',
  'minecraft.java.geckolib5',
  'minecraft.java_block',
] as const satisfies readonly AnimationExportTarget[]) {
  const { document: proxiedDoc, reads } = wrapClipsWithPropertyCounters(syntheticDocument);
  const report = analyzeProjectAnimationCapabilities(proxiedDoc, targetId);
  assert.deepEqual(
    report.clips.map((clip) => clip.clipId),
    ['alpha_idle', 'beta_walk'],
    `${targetId} must sort clips deterministically.`,
  );
  assert.equal(report.exportable, true);
  assert.equal(report.previewable, targetId === 'gltf.2' || targetId === 'minecraft.java_block');

  for (const clipId of ['alpha_idle', 'beta_walk']) {
    const clipReport = report.clips.find((clip) => clip.clipId === clipId);
    assert.ok(clipReport);
    if (targetId === 'gltf.2') {
      // 1 read in analyzeAnimationPreview + 1 read in analyzeGltfClipAdaptations (was 3 before reuse).
      assert.equal(
        reads[clipId]!.startDelay,
        2,
        `gltf.2 must read startDelay twice per clip (preview + single adaptation pass) for ${clipId}, not three times.`,
      );
      assert.ok(clipReport.exportAdaptations.some((item) => item.code === 'start_delay'));
      assert.ok(clipReport.exportAdaptations.some((item) => item.code === 'blend_weight'));
      assert.ok(clipReport.exportAdaptations.some((item) => item.code === 'sound_trigger'));
    } else if (targetId === 'minecraft.bedrock' || targetId === 'minecraft.java.geckolib5') {
      // 1 read in minecraftCueAdaptations + 1 read in minecraftCueTracks (was 3 before reuse).
      assert.equal(
        reads[clipId]!.cues,
        2,
        `${targetId} must read cues twice per clip (single adaptation pass + export track check) for ${clipId}, not three times.`,
      );
      assert.ok(
        clipReport.exportAdaptations.some(
          (item) => item.disposition === 'converted' && item.code === 'sound_trigger',
        ),
      );
      assert.ok(
        clipReport.exportAdaptations.some(
          (item) => item.disposition === 'omitted' && item.code === 'timeline_trigger',
        ),
      );
    } else {
      assert.deepEqual(
        clipReport.exportAdaptations.map((item) => item.code),
        ['animations_unsupported'],
      );
    }
  }
}

// 2. Receipt assembly reuses validated animationCapabilities without re-scanning animations,
//    and validated exports preserve findings, receipts, API shapes, and deterministic artifacts.
const targetCases: readonly {
  readonly adapter: ExportAdapterInput;
  readonly profileId: AnimationExportTarget;
}[] = [
  { adapter: { target: 'glb', modelPath: 'receipt_wolf' }, profileId: 'gltf.2' },
  {
    adapter: { target: 'bedrock', namespace: 'ashfox', modelPath: 'receipt_wolf' },
    profileId: 'minecraft.bedrock',
  },
  {
    adapter: { target: 'geckolib5', namespace: 'ashfox', modelPath: 'receipt_wolf' },
    profileId: 'minecraft.java.geckolib5',
  },
  {
    adapter: { target: 'java_block', namespace: 'ashfox', modelPath: 'receipt_wolf' },
    profileId: 'minecraft.java_block',
  },
];

const run = async (): Promise<void> => {
  for (const { adapter, profileId } of targetCases) {
    const preflight = validateAssetProjectExportTarget(project, adapter);
    assert.deepEqual(Object.keys(preflight).sort(), ['findings', 'valid']);
    assert.equal(preflight.valid, true);

    const adapted = adaptProjectForExport(project.document, adapter);
    const validated = validateExportTarget(adapted, {
      profileId,
      errorMessage: `${profileId} validation failed.`,
    });
    assert.equal(Object.isFrozen(validated.animationCapabilities), true);
    assert.equal(Object.isFrozen(validated.animationCapabilities.clips), true);
    assert.deepEqual(
      validated.animationCapabilities,
      analyzeProjectAnimationCapabilities(validated.document, profileId),
    );

    // Guard clip capability fields to prove createExportAdaptationReceipt reuses the passed report
    // without re-running analyzeProjectAnimationCapabilities (Minecraft name adaptations still read clip ids/names).
    const forbiddenClipProps = new Set<PropertyKey>([
      'channels',
      'triggers',
      'cues',
      'startDelay',
      'loopDelay',
      'blendWeight',
      'animationTimeUpdate',
      'overridePreviousAnimation',
    ]);
    const guardedAnimations: Record<string, AnimationClip> = {};
    for (const [clipId, clip] of Object.entries(validated.document.animations)) {
      guardedAnimations[clipId] = new Proxy(clip, {
        get(target, prop, receiver) {
          if (forbiddenClipProps.has(prop)) {
            throw new Error(
              `createExportAdaptationReceipt must not re-analyze clip.${String(prop)}`,
            );
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }
    const guardedDocument = {
      ...validated.document,
      animations: guardedAnimations,
    } as ExportAdaptedDocument;
    const expectedReceipt = createExportAdaptationReceipt(
      guardedDocument,
      validated.animationCapabilities,
    );

    // Reject a capability report built for a different target profile.
    const wrongTarget: AnimationExportTarget =
      profileId === 'gltf.2' ? 'minecraft.bedrock' : 'gltf.2';
    assert.throws(
      () =>
        createExportAdaptationReceipt(
          validated.document,
          analyzeProjectAnimationCapabilities(validated.document, wrongTarget),
        ),
      TypeError,
    );

    const resolveBlob = async (ref: { readonly key: string }) => {
      const texture = Object.values(project.document.textures).find(
        (candidate) => candidate.source.key === ref.key,
      );
      return texture
        ? {
            bytes: encodeCanonicalPng(rasterizeTexture(project.document, texture)),
            contentType: 'image/png',
          }
        : null;
    };
    const clipCount = Object.keys(project.document.animations).length;
    const origAnalyzeProject = projectCapability.analyzeProjectAnimationCapabilities;
    const origAnalyzeExport = exportAnalysis.analyzeAnimationExport;
    const origAnalyzeAdaptations = exportAnalysis.analyzeAnimationExportAdaptations;
    let projectCapabilityCalls = 0;
    let exportAnalysisCalls = 0;
    let exportAdaptationCalls = 0;

    let first;
    try {
      (
        projectCapability as {
          analyzeProjectAnimationCapabilities: typeof origAnalyzeProject;
        }
      ).analyzeProjectAnimationCapabilities = (...args) => {
        projectCapabilityCalls += 1;
        return origAnalyzeProject(...args);
      };
      (
        exportAnalysis as {
          analyzeAnimationExport: typeof origAnalyzeExport;
        }
      ).analyzeAnimationExport = (...args) => {
        exportAnalysisCalls += 1;
        return origAnalyzeExport(...args);
      };
      (
        exportAnalysis as {
          analyzeAnimationExportAdaptations: typeof origAnalyzeAdaptations;
        }
      ).analyzeAnimationExportAdaptations = (...args) => {
        exportAdaptationCalls += 1;
        return origAnalyzeAdaptations(...args);
      };
      first = await compileProjectBundleResolved(project, adapter, { resolveBlob });
    } finally {
      (
        projectCapability as {
          analyzeProjectAnimationCapabilities: typeof origAnalyzeProject;
        }
      ).analyzeProjectAnimationCapabilities = origAnalyzeProject;
      (
        exportAnalysis as {
          analyzeAnimationExport: typeof origAnalyzeExport;
        }
      ).analyzeAnimationExport = origAnalyzeExport;
      (
        exportAnalysis as {
          analyzeAnimationExportAdaptations: typeof origAnalyzeAdaptations;
        }
      ).analyzeAnimationExportAdaptations = origAnalyzeAdaptations;
    }

    assert.equal(
      projectCapabilityCalls,
      1,
      `${profileId} compileProjectBundleResolved must analyze project animation capabilities once.`,
    );
    assert.equal(
      exportAnalysisCalls,
      clipCount,
      `${profileId} compileProjectBundleResolved must analyze clip export issues once per clip.`,
    );
    assert.equal(
      exportAdaptationCalls,
      clipCount,
      `${profileId} compileProjectBundleResolved must analyze clip export adaptations once per clip.`,
    );

    const second = await compileProjectBundleResolved(project, adapter, { resolveBlob });

    assert.equal(Object.isFrozen(first.adaptations), true);
    assert.deepEqual(first.findings, preflight.findings);
    assert.deepEqual(first.adaptations, expectedReceipt);
    assert.deepEqual(first.adaptations, second.adaptations);
    assert.deepEqual(first.findings, second.findings);
    assert.deepEqual(first.lineage.files, second.lineage.files);
  }
};

const pending = run();
if (globalThis.__ashfoxEngineTestPromises) {
  globalThis.__ashfoxEngineTestPromises.push(pending);
} else {
  void pending.catch((error: unknown) => {
    setImmediate(() => {
      throw error;
    });
  });
}
