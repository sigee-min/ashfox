import { firstSurfaceIssue } from '../../model/measurement/coplanar';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import type { AuditGateResult } from '../contract';
import type { CraftFloorReport } from './craftFloor';
import {
  findOccludedExpressionDetails,
  findOverhangingExpressionDetails,
  findPinprickEyeSlots,
} from './exprAudit';
import { findNeonEyeSlots } from './eyeAudit';
import type { AuditSceneGeometry } from './geometry';
import type { AuditRasterStats } from '../raster/rasterStats';
import { evaluateJointIntegrityGate } from './jointIntegrity';
import { findFloatingComponents, findBuriedCubes } from './silhouette';
import { poseBonesAt, type PosedTransform } from './poseObb';
import {
  buildBuriedSuggestedFix,
  buildFloatingSuggestedFix,
  buildGroundSuggestedFix,
} from './spatialFixes';
import type { TelemetrySummary } from './telemetrySum';
import { evaluateVehicleCabinGates } from './vehicleCabin';
import { evaluateHandheldGripGate, evaluateNoBakedHandheldWeaponsGate } from './weaponGrip';

const structuralGate = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  craft?: CraftFloorReport,
): AuditGateResult => {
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
  const craftFail = minOk
    ? craft?.blockingFailures.find((c) => c.id !== 'craft.pbrHeadroom')
    : undefined;
  if (craftFail) {
    return {
      id: 'profile_structural_minimum',
      passed: false,
      message: `${craftFail.id}: ${craftFail.summary}`,
      targets: craftFail.targets,
      fix: craftFail.fix,
      suggestedFix: {
        target: craftFail.targets[0] ?? profile,
        field: 'geometry',
        hint: craftFail.fix,
      },
    };
  }
  const fix =
    profile === 'creature'
      ? 'Add hierarchical body/head/limb bones and >= 6 articulated visible parts.'
      : 'Add secondary structural parts to meet the profile minimum.';
  return {
    id: 'profile_structural_minimum',
    passed: minOk,
    message: minOk ? `Meets structural minimum for ${profile} (${parts} parts).` : minMsg,
    targets: [],
    fix,
    ...(minOk ? {} : { suggestedFix: { target: profile, field: 'geometry', hint: fix } }),
  };
};

const preGrainGate = (
  telemetry: TelemetrySummary,
  telemetryAvailable: boolean,
  raster: AuditRasterStats,
  craft?: CraftFloorReport,
): AuditGateResult => {
  if (!telemetryAvailable) {
    const ok = raster.lumRange >= 0.06;
    const fix = 'Author palette roles, gradients, borders, or AO patterns before grain/tone.';
    return {
      id: 'pre_grain_authored_floor',
      passed: ok,
      message: ok
        ? 'Authored surface tonal floor satisfied (telemetry unavailable; checked raster spread).'
        : `Pre-grain telemetry unavailable and surface luminance range (${raster.lumRange.toFixed(3)}) is near flat.`,
      targets: [],
      fix,
      ...(ok ? {} : { suggestedFix: { target: 'texture', field: 'palette', hint: fix } }),
    };
  }
  const ok = telemetry.globalDeltaRatio >= 0.05 && telemetry.maxDistinctRoles >= 2;
  const pbrFail = ok
    ? craft?.blockingFailures.find((c) => c.id === 'craft.pbrHeadroom')
    : undefined;
  if (pbrFail) {
    return {
      id: 'pre_grain_authored_floor',
      passed: false,
      message: `${pbrFail.id}: ${pbrFail.summary}`,
      targets: pbrFail.targets,
      fix: pbrFail.fix,
      suggestedFix: {
        target: pbrFail.targets[0] ?? 'surface',
        field: 'pbr',
        hint: pbrFail.fix,
      },
    };
  }
  const fix =
    'Add multi-role patterns (gradient, border, stripe, ao) or stamps on charts before grain.';
  return {
    id: 'pre_grain_authored_floor',
    passed: ok,
    message: ok
      ? `Pre-grain authored delta ${(telemetry.globalDeltaRatio * 100).toFixed(1)}% across ${telemetry.maxDistinctRoles}+ palette roles.`
      : `Bare fill detected: only ${(telemetry.globalDeltaRatio * 100).toFixed(1)}% pre-grain authored delta (min 5%) and max ${telemetry.maxDistinctRoles} roles/chart.`,
    targets: ok ? [] : telemetry.bareChartIds,
    fix,
    ...(ok
      ? {}
      : {
          suggestedFix: {
            target: telemetry.bareChartIds[0] ?? 'texture',
            field: 'pattern',
            hint: fix,
          },
        }),
  };
};

const expressionOverhangGate = (
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  const details = findOverhangingExpressionDetails(scene, 0.5, restWorld);
  const firstFix = details[0]?.suggestedFix;
  return {
    id: 'no_overhanging_expression_slots',
    passed: details.length === 0,
    message:
      details.length === 0
        ? 'All active expression_slot planes project cleanly onto owning solid geometry.'
        : `${details.length} active expression_slot plane(s) overhang owning solid bounds by > 0.5u.`,
    targets: details.slice(0, 6).map((d) => d.nodeId),
    fix: 'Align expression_slot origin/size/u_axis with bone_world_origin + skull_origin so all 4 corners lie within 0.5u of the skull.',
    ...(firstFix ? { suggestedFix: firstFix } : {}),
  };
};

const expressionOcclusionGate = (
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  const details = findOccludedExpressionDetails(scene, restWorld);
  const firstFix = details[0]?.suggestedFix;
  return {
    id: 'no_occluded_expression_slots',
    passed: details.length === 0,
    message:
      details.length === 0
        ? 'All active expression_slot eye bands are clear of occluding head/muzzle/accessory cubes.'
        : `${details.length} active expression_slot plane(s) occluded in front by solid head/muzzle/accessory geometry.`,
    targets: details.slice(0, 6).map((d) => d.occluderId),
    fix: 'Separate muzzle/jaw/brim geometry below or above the expression_slot eye band along its face normal.',
    ...(firstFix ? { suggestedFix: firstFix } : {}),
  };
};

const visibleGeometryGate = (scene: AuditSceneGeometry, hasVisible: boolean): AuditGateResult => ({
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
});

const BASE_PLATE_NAME_RE = /(?:^|\/)(?:base_?plate|pedestal|plinth|stand_?plate)$/i;

const findCreatureBasePlate = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
): AuditSceneGeometry['obbs'][number] | null => {
  if (profile !== 'creature' || scene.boneCount < 4) return null;
  const totalSpanX = scene.worldMax[0] - scene.worldMin[0];
  const totalSpanY = scene.worldMax[1] - scene.worldMin[1];
  const totalSpanZ = scene.worldMax[2] - scene.worldMin[2];
  if (totalSpanY < 10) return null;
  const floorCut = scene.worldMin[1] + 0.15;
  for (const obb of scene.obbs) {
    if (obb.isPlane || obb.aabbMin[1] > floorCut) continue;
    const h = obb.aabbMax[1] - obb.aabbMin[1];
    if (h > 1.05) continue;
    const w = obb.aabbMax[0] - obb.aabbMin[0];
    const d = obb.aabbMax[2] - obb.aabbMin[2];
    const wideSlab = w >= totalSpanX * 0.72 && d >= totalSpanZ * 0.72 && w >= 4 && d >= 4;
    if (wideSlab || BASE_PLATE_NAME_RE.test(obb.nodeId)) return obb;
  }
  return null;
};

const isSocketMountedProp = (
  profile: AssetQualityProfile,
  rawTelemetry?: AssetAuthoringTelemetry,
): boolean => {
  if (profile !== 'prop') return false;
  return Boolean(
    rawTelemetry?.rigContract === 'ArmorPieceRig' ||
    rawTelemetry?.anchors?.some((a) => a.id === 'grip') ||
    rawTelemetry?.rigSockets?.some((s) => s.id === 'grip' || s.contract === 'HandGrip'),
  );
};

const groundContactGate = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  grounded: boolean,
  restWorld: ReadonlyMap<string, PosedTransform>,
  rawTelemetry?: AssetAuthoringTelemetry,
): AuditGateResult => {
  if (isSocketMountedProp(profile, rawTelemetry)) {
    return {
      id: 'ground_contact',
      passed: true,
      message: 'Socket-mounted equipment prop centered at attachment mount frame.',
      targets: [],
      fix: '',
    };
  }
  const plate = grounded ? findCreatureBasePlate(profile, scene) : null;
  if (plate) {
    const hint = `Remove flat pedestal base plate "${plate.nodeId}" and seat feet directly at Y = 0.`;
    return {
      id: 'ground_contact',
      passed: false,
      message: `Creature sits on a flat base plate "${plate.nodeId}" instead of direct grounded feet.`,
      targets: [plate.nodeId],
      fix: hint,
      suggestedFix: { target: plate.nodeId, field: 'geometry', hint },
    };
  }
  const fix = 'Align lowest feet/base geometry to Y = 0.';
  const failure = grounded ? null : buildGroundSuggestedFix(scene, restWorld);
  return {
    id: 'ground_contact',
    passed: grounded,
    message: grounded
      ? `Grounded at minY = ${scene.worldMin[1].toFixed(2)}.`
      : `Model rests at minY = ${scene.worldMin[1].toFixed(2)} (expected -0.5..1.0).`,
    targets: failure ? failure.targets : [],
    fix,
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
  const floatFix =
    floating.length > 0 ? buildFloatingSuggestedFix(scene.obbs, floating, restWorld) : undefined;
  const buriedFix =
    buried.length > 0 ? buildBuriedSuggestedFix(scene.broadPhase, buried, restWorld) : undefined;
  return [
    visibleGeometryGate(scene, hasVisible),
    groundContactGate(profile, scene, grounded, restWorld, rawTelemetry),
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
    expressionOverhangGate(scene, restWorld),
    expressionOcclusionGate(scene, restWorld),
  ];
};

const textureCoverageGate = (raster: AuditRasterStats): AuditGateResult => ({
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
});

const antiNoiseCoherenceGate = (raster: AuditRasterStats): AuditGateResult => {
  const clean =
    raster.isolatedNoiseRate <= 0.08 &&
    raster.checkerRate <= 0.1 &&
    raster.highFreqClutterRate <= 0.45;
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  const summary = `${pct(raster.isolatedNoiseRate)} / ${pct(raster.checkerRate)} / clutter ${pct(raster.highFreqClutterRate)}`;
  return {
    id: 'anti_noise_coherence',
    passed: clean,
    message: clean
      ? `Noise / checker / clutter (${summary}) within limits.`
      : `Excessive 1px noise or checkerboard (${summary}).`,
    targets: clean ? [] : raster.noisyTextureIds,
    fix: 'Replace confetti noise and 1px checker dithering with cohesive organic gradients and clustered textures.',
    ...(clean
      ? {}
      : {
          suggestedFix: {
            target: raster.noisyTextureIds[0] ?? 'texture',
            field: 'grain',
            hint: `Replace high-frequency noise on "${raster.noisyTextureIds[0] ?? 'texture'}" with cohesive gradients or clustered patterns.`,
          },
        }),
  };
};

const expressionEyeSizeGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
): AuditGateResult => {
  const details = findPinprickEyeSlots(model, scene);
  const first = details[0];
  return {
    id: 'readable_expression_eye_size',
    passed: details.length === 0,
    message:
      details.length === 0
        ? 'All masked eye expression_slot glyphs meet minimum readable size.'
        : `${details.length} eye expression_slot(s) have pinprick eye area (${first!.eyeAreaU2.toFixed(2)}u^2, ${(first!.ratio * 100).toFixed(1)}% of skull face).`,
    targets: details.slice(0, 6).map((d) => d.nodeId),
    fix: 'Use >= 2x2 / 3x3 expressive eye glyphs with sclera/glint covering >= 2.0u^2 and >= 4% of skull face area.',
    ...(first ? { suggestedFix: first.suggestedFix } : {}),
  };
};

const expressionNaturalEyeGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
): AuditGateResult => {
  const details = findNeonEyeSlots(model, scene);
  const first = details[0];
  return {
    id: 'natural_eye_chromaticity',
    passed: details.length === 0,
    message:
      details.length === 0
        ? 'All non-emissive eye expression_slots use natural OKLCH iris tones.'
        : `${details.length} non-emissive eye slot(s) contain bright glowing/LED irises (C=${first!.maxChroma.toFixed(2)}, ${Math.round(first!.glowingRatio * 100)}% neon texels).`,
    targets: details.slice(0, 6).map((d) => d.nodeId),
    fix: 'Replace bright neon/LED iris hues with natural hazel, deep amber, slate-blue, forest, or charcoal OKLCH tones (unless emissive/magical).',
    ...(first ? { suggestedFix: first.suggestedFix } : {}),
  };
};

/** Evaluate all deterministic hard quality gates across geometry, rigs, expressions, and textures. */
export const evaluateHardGates = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  raster: AuditRasterStats,
  telemetry: TelemetrySummary,
  telemetryAvailable: boolean,
  craft: CraftFloorReport,
  model: CompiledModel,
  rawTelemetry?: AssetAuthoringTelemetry,
): readonly AuditGateResult[] => {
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  const eye = craft.checks.find((c) => c.id === 'craft.eyePlacement')!;
  const issue = firstSurfaceIssue(model.scene);
  return [
    {
      id: 'no_coplanar_overlap',
      passed: !issue,
      message: issue?.message ?? 'No overlapping coplanar cube faces.',
      targets: issue?.targets ?? [],
      fix: 'Partition shared exterior surfaces and verify rest transforms.',
    },
    {
      id: 'visible_texture_eyes',
      passed: !eye.blocking,
      message: eye.summary,
      targets: eye.targets,
      fix: eye.fix,
    },
    ...spatialGates(profile, scene, restWorld, rawTelemetry),
    expressionEyeSizeGate(model, scene),
    expressionNaturalEyeGate(model, scene),
    evaluateHandheldGripGate(model, scene, rawTelemetry),
    evaluateNoBakedHandheldWeaponsGate(model, scene, rawTelemetry),
    ...evaluateVehicleCabinGates(model, scene, rawTelemetry),
    evaluateJointIntegrityGate(model, scene, rawTelemetry),
    textureCoverageGate(raster),
    preGrainGate(telemetry, telemetryAvailable, raster, craft),
    antiNoiseCoherenceGate(raster),
    structuralGate(profile, scene, craft),
  ];
};
