import { round2 } from '@ashfox/internal-contracts';
import { firstSurfaceIssue } from '../../model/measurement/coplanar';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import type { AuditGateResult, AuditSuggestedFix } from '../contract';
import { closestPointOnObb, evaluateExpressionGates, nearestObb } from './exprAudit';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import type { AuditRasterStats } from '../raster/rasterStats';
import { evaluateJointIntegrityGate } from './jointIntegrity';
import { findEnclosingOpaqueSolid, findFloatingComponents, findBuriedCubes } from './silhouette';
import { inverseObbOriginDelta, poseBonesAt, type PosedTransform } from './poseObb';
import { evaluateVehicleCabinGates } from './vehicleCabin';
import { evaluateHandheldGripGate } from './weaponGrip';
import { gripSocket } from './weaponGripAxis';

const buildGroundSuggestedFix = (
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): { readonly suggestedFix: AuditSuggestedFix; readonly targets: readonly string[] } => {
  const groundDy = -scene.worldMin[1];
  const worldDelta: readonly [number, number, number] = [0, groundDy, 0];
  const deltaFor = (o: AuditObb) =>
    inverseObbOriginDelta(worldDelta, o, o.parentId ? restWorld.get(o.parentId) : undefined);
  let lowest = scene.obbs[0];
  const byDelta = new Map<
    string,
    { readonly delta: readonly [number, number, number]; readonly owners: string[] }
  >();
  for (const obb of scene.obbs) {
    if (lowest && obb.aabbMin[1] < lowest.aabbMin[1]) lowest = obb;
    const d = deltaFor(obb);
    const key = d.join(',');
    const owner = obb.parentId ?? 'root';
    const entry = byDelta.get(key) ?? { delta: d, owners: [] };
    if (!entry.owners.includes(owner)) entry.owners.push(owner);
    byDelta.set(key, entry);
  }
  const lowDelta = lowest ? deltaFor(lowest) : ([0, round2(groundDy), 0] as const);
  if (byDelta.size <= 1) {
    return {
      targets: [],
      suggestedFix: {
        target: 'geometry',
        field: 'at',
        delta: lowDelta,
        hint: `Shift authored geometry origins by (${lowDelta[0]}u, ${lowDelta[1]}u, ${lowDelta[2]}u) so minY rests at 0u.`,
      },
    };
  }
  const perOwner = [...byDelta.values()].map(
    (e) => `${e.owners.join(',')}: (${e.delta[0]}u, ${e.delta[1]}u, ${e.delta[2]}u)`,
  );
  const target = lowest?.nodeId ?? 'geometry';
  return {
    targets: perOwner.slice(0, 6),
    suggestedFix: {
      target,
      field: 'at',
      delta: lowDelta,
      hint: `Shift "${target}" origin by (${lowDelta[0]}u, ${lowDelta[1]}u, ${lowDelta[2]}u) (per-bone: ${perOwner.join('; ')}) so minY rests at 0u.`,
    },
  };
};

const groundContactGate = (
  socketMounted: boolean,
  scene: AuditSceneGeometry,
  grounded: boolean,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  if (socketMounted) {
    return {
      id: 'ground_contact',
      passed: true,
      message: 'Socket-mounted equipment prop centered at attachment mount frame.',
      targets: [],
      fix: '',
    };
  }
  const failure = grounded ? null : buildGroundSuggestedFix(scene, restWorld);
  return {
    id: 'ground_contact',
    passed: grounded,
    message: grounded
      ? `Grounded at minY = ${scene.worldMin[1].toFixed(2)}.`
      : `Model rests at minY = ${scene.worldMin[1].toFixed(2)} (expected -0.5..1.0).`,
    targets: failure ? failure.targets : [],
    fix: 'Align lowest feet/base geometry to Y = 0.',
    ...(failure ? { suggestedFix: failure.suggestedFix } : {}),
  };
};

const spatialGates = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
  rawTelemetry?: AssetAuthoringTelemetry,
): readonly AuditGateResult[] => {
  const floating = findFloatingComponents(scene.broadPhase, 0.15);
  const buried = findBuriedCubes(scene.broadPhase);
  const hasVisible = scene.obbs.length >= 1 && scene.enabledFaces.length > 0;
  const grounded = hasVisible && scene.worldMin[1] >= -0.5 && scene.worldMin[1] <= 1.0;

  let floatFix: AuditSuggestedFix | undefined;
  const floatId = floating[0];
  if (floatId) {
    const floatSet = new Set(floating);
    const fObb = scene.obbs.find((o) => o.nodeId === floatId);
    const mains = scene.obbs.filter((o) => !floatSet.has(o.nodeId));
    floatFix =
      !fObb || mains.length === 0
        ? {
            target: floatId,
            field: 'at',
            hint: `Attach floating part "${floatId}" to the main connected volume within 0.15u.`,
          }
        : (() => {
            const nearest = nearestObb(fObb.center, mains)!.obb;
            const onMain = closestPointOnObb(fObb.center, nearest);
            const onFloat = closestPointOnObb(onMain, fObb);
            const delta = inverseObbOriginDelta(
              [onMain[0] - onFloat[0], onMain[1] - onFloat[1], onMain[2] - onFloat[2]],
              fObb,
              fObb.parentId ? restWorld.get(fObb.parentId) : undefined,
            );
            return {
              target: floatId,
              field: 'at',
              delta,
              hint: `Shift floating part "${floatId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to connect with "${nearest.nodeId}".`,
            };
          })();
  }

  let buriedFix: AuditSuggestedFix | undefined;
  const buriedId = buried[0];
  if (buriedId) {
    const inner = scene.broadPhase.obbs.find((o) => o.nodeId === buriedId);
    const outer = inner ? findEnclosingOpaqueSolid(inner, scene.broadPhase) : undefined;
    buriedFix =
      !inner || !outer
        ? { target: buriedId, field: 'at', hint: `Expose or remove buried cube "${buriedId}".` }
        : (() => {
            const delta = inverseObbOriginDelta(
              [0, outer.aabbMax[1] - inner.aabbMin[1] + 0.1, 0],
              inner,
              inner.parentId ? restWorld.get(inner.parentId) : undefined,
            );
            return {
              target: buriedId,
              field: 'at',
              delta,
              hint: `Shift buried cube "${buriedId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) out of "${outer.nodeId}" or remove it.`,
            };
          })();
  }

  const socketMounted =
    profile === 'prop' &&
    Boolean(rawTelemetry?.armor || rawTelemetry?.grip || gripSocket(rawTelemetry));
  return [
    {
      id: 'visible_geometry',
      passed: hasVisible,
      message: hasVisible
        ? `${scene.obbs.length} visible primitives with ${scene.enabledFaces.length} enabled faces.`
        : 'Model has no visible cubes or planes with enabled faces.',
      targets: [],
      fix: 'Add at least one visible cube or plane component.',
      ...(hasVisible
        ? {}
        : {
            suggestedFix: {
              target: 'geometry',
              field: 'cubes',
              hint: 'Add at least one visible cube or plane component with enabled faces.',
            },
          }),
    },
    groundContactGate(socketMounted, scene, grounded, restWorld),
    {
      id: 'no_disconnected_floating_parts',
      passed: floating.length === 0,
      message:
        floating.length === 0
          ? 'All visible parts form one connected volume within 0.15u.'
          : `${floating.length} floating part(s) detached by > 0.15u from main body.`,
      targets: floating.slice(0, 6),
      fix: 'Attach or socket-connect detached parts to the parent volume.',
      ...(floatFix ? { suggestedFix: floatFix } : {}),
    },
    {
      id: 'no_buried_hidden_cubes',
      passed: buried.length === 0,
      message:
        buried.length === 0
          ? 'No cube is completely enclosed inside an opaque cube.'
          : `${buried.length} cube(s) completely buried inside opaque geometry.`,
      targets: buried.slice(0, 6),
      fix: 'Remove or expose inner cubes completely hidden inside larger opaque cubes.',
      ...(buriedFix ? { suggestedFix: buriedFix } : {}),
    },
  ];
};

/** Evaluate all deterministic hard quality gates across geometry, rigs, expressions, and textures. */
export const evaluateHardGates = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  raster: AuditRasterStats,
  model: CompiledModel,
  rawTelemetry?: AssetAuthoringTelemetry,
  restWorld: ReadonlyMap<string, PosedTransform> = poseBonesAt(model.scene.nodes, new Map(), 0),
): readonly AuditGateResult[] => {
  const issue = firstSurfaceIssue(model.scene);
  const cleanNoise =
    raster.isolatedNoiseRate <= 0.08 &&
    raster.checkerRate <= 0.1 &&
    raster.highFreqClutterRate <= 0.45;
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  const noiseSummary = `${pct(raster.isolatedNoiseRate)} / ${pct(raster.checkerRate)} / clutter ${pct(raster.highFreqClutterRate)}`;
  const parts = scene.obbs.length;
  const minOk =
    profile === 'creature'
      ? parts >= 6 && scene.boneCount >= 3
      : profile === 'prop'
        ? parts >= 3
        : parts >= 1;
  const minMsg =
    profile === 'creature'
      ? `creature requires >= 6 visible parts and >= 3 bones (got ${parts} parts, ${scene.boneCount} bones).`
      : profile === 'prop'
        ? `prop requires >= 3 visible parts (got ${parts}).`
        : `block requires >= 1 visible part (got ${parts}).`;
  const minFix =
    profile === 'creature'
      ? 'Add hierarchical body/head/limb bones and >= 6 articulated visible parts.'
      : 'Add secondary structural parts to meet the profile minimum.';
  return [
    {
      id: 'no_coplanar_overlap',
      passed: !issue,
      message: issue?.message ?? 'No overlapping coplanar cube faces.',
      targets: issue?.targets ?? [],
      fix: 'Partition shared exterior surfaces and verify rest transforms.',
    },
    ...spatialGates(profile, scene, restWorld, rawTelemetry),
    ...evaluateExpressionGates(scene, restWorld),
    evaluateHandheldGripGate(model, scene, rawTelemetry, restWorld),
    ...evaluateVehicleCabinGates(model, scene, rawTelemetry, restWorld),
    evaluateJointIntegrityGate(model, scene, restWorld),
    {
      id: 'texture_coverage_complete',
      passed: raster.allFacesCovered,
      message: raster.allFacesCovered
        ? 'All enabled faces map to valid opaque/masked texture regions.'
        : `${raster.missingFaceTargets.length} enabled face(s) lack valid texture coverage.`,
      targets: raster.missingFaceTargets,
      fix: 'Bind every enabled face to a surface texture with non-empty UV coordinates.',
      ...(raster.allFacesCovered
        ? {}
        : {
            suggestedFix: {
              target: raster.missingFaceTargets[0] ?? 'surface',
              field: 'surface',
              hint: `Bind "${raster.missingFaceTargets[0] ?? 'missing face'}" to a surface chart with valid UV coverage.`,
            },
          }),
    },
    {
      id: 'anti_noise_coherence',
      passed: cleanNoise,
      message: cleanNoise
        ? `Noise / checker / clutter (${noiseSummary}) within limits.`
        : `Excessive 1px noise or checkerboard (${noiseSummary}).`,
      targets: cleanNoise ? [] : raster.noisyTextureIds,
      fix: 'Replace confetti noise and 1px checker dithering with cohesive organic gradients and clustered textures.',
      ...(cleanNoise
        ? {}
        : {
            suggestedFix: {
              target: raster.noisyTextureIds[0] ?? 'texture',
              field: 'grain',
              hint: `Replace high-frequency noise on "${raster.noisyTextureIds[0] ?? 'texture'}" with cohesive gradients or clustered patterns.`,
            },
          }),
    },
    {
      id: 'profile_structural_minimum',
      passed: minOk,
      message: minOk ? `Meets structural minimum for ${profile} (${parts} parts).` : minMsg,
      targets: [],
      fix: minFix,
      ...(minOk ? {} : { suggestedFix: { target: profile, field: 'geometry', hint: minFix } }),
    },
  ];
};
