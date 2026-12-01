import { compareText } from '@ashfox/internal-contracts';
import type { AssetQualityProfile, CompiledModel } from '../model/compiled';
import type { AssetAuthoringTelemetry, ChartAuthoringTelemetry } from '../model/telemetry';
import { round2, type AuditGateResult, type AuditSuggestedFix } from './contract';
import type { CraftFloorReport } from './craftFloor';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import type { AuditRasterStats } from './rasterStats';
import { closestPointOnObb, findOverhangingExpressionDetails, pointDistanceToObb } from './anatomy';
import { evaluateJointIntegrityGate } from './jointIntegrity';
import { findBuriedCubes, findEnclosingOpaqueSolid, findFloatingComponents } from './silhouette';
import { evaluateFpsRigGates } from './fpsRig';
import { inversePoseDelta, poseBonesAt, type PosedTransform } from './poseObb';
import { evaluateVehicleCabinGates } from './vehicleCabin';
import { evaluateHandheldGripGate } from './weaponGrip';

export interface TelemetrySummary {
  readonly chartCount: number;
  readonly totalVisibleTexels: number;
  readonly globalDeltaRatio: number;
  readonly craftedChartRatio: number;
  readonly weightedDistinctRoles: number;
  readonly maxDistinctRoles: number;
  readonly aoTexelRatio: number;
  readonly aoChartRatio: number;
  readonly bareChartIds: readonly string[];
  readonly grainModes: readonly string[];
  readonly tones: readonly string[];
  readonly hasProtectedFocalTexels: boolean;
  readonly avgForwardSymmetry: number;
}

const EMPTY_SUMMARY: TelemetrySummary = {
  chartCount: 0,
  totalVisibleTexels: 0,
  globalDeltaRatio: 0,
  craftedChartRatio: 0,
  weightedDistinctRoles: 0,
  maxDistinctRoles: 0,
  aoTexelRatio: 0,
  aoChartRatio: 0,
  bareChartIds: [],
  grainModes: [],
  tones: [],
  hasProtectedFocalTexels: false,
  avgForwardSymmetry: 0,
};

interface TelemetryAcc {
  visible: number;
  delta: number;
  ao: number;
  crafted: number;
  aoCharts: number;
  weightedRoles: number;
  maxDistinctRoles: number;
  hasProtected: boolean;
  symSum: number;
  symCount: number;
  readonly bareChartIds: string[];
  readonly grainSet: Set<string>;
}

const isChartCrafted = (c: ChartAuthoringTelemetry): boolean =>
  c.distinctRoles >= 2 || (c.visibleTexels > 0 && c.authoredDeltaTexels / c.visibleTexels >= 0.12);

const recordChartTelemetry = (
  acc: TelemetryAcc,
  c: ChartAuthoringTelemetry,
  forward: CompiledModel['forward'],
): void => {
  acc.visible += c.visibleTexels;
  acc.delta += c.authoredDeltaTexels;
  acc.ao += c.aoTexels;
  acc.weightedRoles += c.distinctRoles * c.visibleTexels;
  acc.maxDistinctRoles = Math.max(acc.maxDistinctRoles, c.distinctRoles);
  if (c.aoTexels > 0) acc.aoCharts += 1;
  if (c.protectedTexels > 0) acc.hasProtected = true;
  if (isChartCrafted(c)) acc.crafted += 1;
  else acc.bareChartIds.push(c.id);
  for (const mode of Object.values(c.regionGrainModes)) acc.grainSet.add(mode);
  const sym = c.faceSymmetry[forward] ?? c.faceSymmetry.flat;
  if (sym !== undefined && c.authoredDeltaTexels > 0) {
    acc.symSum += sym;
    acc.symCount += 1;
  }
};

export const summarizeTelemetry = (
  telemetry: AssetAuthoringTelemetry | undefined,
  forward: CompiledModel['forward'],
): TelemetrySummary => {
  if (telemetry === undefined) return EMPTY_SUMMARY;
  const textures = Object.values(telemetry.textures);
  const charts = textures.flatMap((t) => t.charts);
  const acc: TelemetryAcc = {
    visible: 0,
    delta: 0,
    ao: 0,
    crafted: 0,
    aoCharts: 0,
    weightedRoles: 0,
    maxDistinctRoles: 0,
    hasProtected: false,
    symSum: 0,
    symCount: 0,
    bareChartIds: [],
    grainSet: new Set<string>(),
  };
  for (const chart of charts) recordChartTelemetry(acc, chart, forward);
  const n = charts.length;
  return {
    chartCount: n,
    totalVisibleTexels: acc.visible,
    globalDeltaRatio: acc.visible > 0 ? acc.delta / acc.visible : 0,
    craftedChartRatio: n > 0 ? acc.crafted / n : 0,
    weightedDistinctRoles: acc.visible > 0 ? acc.weightedRoles / acc.visible : 0,
    maxDistinctRoles: acc.maxDistinctRoles,
    aoTexelRatio: acc.visible > 0 ? acc.ao / acc.visible : 0,
    aoChartRatio: n > 0 ? acc.aoCharts / n : 0,
    bareChartIds: acc.bareChartIds.sort(compareText).slice(0, 6),
    grainModes: [...acc.grainSet].sort(compareText),
    tones: [...new Set(textures.map((t) => t.tone))].sort(compareText),
    hasProtectedFocalTexels: acc.hasProtected,
    avgForwardSymmetry: acc.symCount > 0 ? acc.symSum / acc.symCount : 0,
  };
};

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

const buildFloatingSuggestedFix = (
  obbs: readonly AuditObb[],
  floating: readonly string[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix | undefined => {
  const floatId = floating[0];
  if (!floatId) return undefined;
  const floatSet = new Set(floating);
  const fObb = obbs.find((o) => o.nodeId === floatId);
  const mains = obbs.filter((o) => !floatSet.has(o.nodeId));
  if (!fObb || mains.length === 0) {
    return {
      target: floatId,
      field: 'origin',
      hint: `Attach floating part "${floatId}" to the main connected volume within 0.15u.`,
    };
  }
  let nearest = mains[0]!;
  let minDist = pointDistanceToObb(fObb.center, nearest);
  for (let i = 1; i < mains.length; i += 1) {
    const d = pointDistanceToObb(fObb.center, mains[i]!);
    if (d < minDist) {
      minDist = d;
      nearest = mains[i]!;
    }
  }
  const onMain = closestPointOnObb(fObb.center, nearest);
  const onFloat = closestPointOnObb(onMain, fObb);
  const delta = inversePoseDelta(
    [onMain[0] - onFloat[0], onMain[1] - onFloat[1], onMain[2] - onFloat[2]],
    fObb.parentId ? restWorld.get(fObb.parentId) : undefined,
  );
  return {
    target: floatId,
    field: 'origin',
    delta,
    hint: `Shift floating part "${floatId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to connect with "${nearest.nodeId}".`,
  };
};

const buildBuriedSuggestedFix = (
  obbs: readonly AuditObb[],
  buried: readonly string[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix | undefined => {
  const buriedId = buried[0];
  if (!buriedId) return undefined;
  const inner = obbs.find((o) => o.nodeId === buriedId);
  const outer = inner ? findEnclosingOpaqueSolid(inner, obbs) : undefined;
  if (!inner || !outer) {
    return {
      target: buriedId,
      field: 'origin',
      hint: `Expose or remove buried cube "${buriedId}".`,
    };
  }
  const dy = outer.aabbMax[1] - inner.aabbMin[1] + 0.1;
  const delta = inversePoseDelta(
    [0, dy, 0],
    inner.parentId ? restWorld.get(inner.parentId) : undefined,
  );
  return {
    target: buriedId,
    field: 'origin',
    delta,
    hint: `Shift buried cube "${buriedId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) out of "${outer.nodeId}" or remove it.`,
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

const groundContactGate = (scene: AuditSceneGeometry, grounded: boolean): AuditGateResult => {
  const groundDy = round2(-scene.worldMin[1]);
  return {
    id: 'ground_contact',
    passed: grounded,
    message: grounded
      ? `Grounded at minY = ${scene.worldMin[1].toFixed(2)}.`
      : `Model rests at minY = ${scene.worldMin[1].toFixed(2)} (expected -0.5..1.0).`,
    targets: [],
    fix: 'Align lowest feet/base geometry to Y = 0.',
    ...(grounded
      ? {}
      : {
          suggestedFix: {
            target: 'geometry',
            field: 'origin',
            delta: [0, groundDy, 0],
            hint: `Shift authored geometry origins by (0u, ${groundDy}u, 0u) so minY rests at 0u.`,
          },
        }),
  };
};

const spatialGates = (
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): readonly AuditGateResult[] => {
  const floating = findFloatingComponents(scene.obbs, 0.15);
  const buried = findBuriedCubes(scene.obbs);
  const hasVisible = scene.obbs.length >= 1 && scene.enabledFaces.length > 0;
  const grounded = hasVisible && scene.worldMin[1] >= -0.5 && scene.worldMin[1] <= 1.0;
  const floatFix =
    floating.length > 0 ? buildFloatingSuggestedFix(scene.obbs, floating, restWorld) : undefined;
  const buriedFix =
    buried.length > 0 ? buildBuriedSuggestedFix(scene.obbs, buried, restWorld) : undefined;
  return [
    visibleGeometryGate(scene, hasVisible),
    groundContactGate(scene, grounded),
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
  ];
};

export const evaluateHardGates = (
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  raster: AuditRasterStats,
  telemetry: TelemetrySummary,
  telemetryAvailable: boolean,
  craft?: CraftFloorReport,
  model?: CompiledModel,
  rawTelemetry?: AssetAuthoringTelemetry,
): readonly AuditGateResult[] => {
  const cleanNoise = raster.isolatedNoiseRate <= 0.2 && raster.checkerRate <= 0.18;
  const restWorld = model ? poseBonesAt(model.scene.nodes, new Map(), 0) : new Map();
  return [
    ...spatialGates(scene, restWorld),
    evaluateHandheldGripGate(model, scene, rawTelemetry),
    ...evaluateFpsRigGates(model, scene),
    ...evaluateVehicleCabinGates(model, scene, rawTelemetry),
    evaluateJointIntegrityGate(model, scene, rawTelemetry),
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
    preGrainGate(telemetry, telemetryAvailable, raster, craft),
    {
      id: 'anti_noise_coherence',
      passed: cleanNoise,
      message: cleanNoise
        ? `Noise ${(raster.isolatedNoiseRate * 100).toFixed(1)}% / checker ${(raster.checkerRate * 100).toFixed(1)}% within limits (<= 20% / 18%).`
        : `Excessive 1px noise or checkerboard (${(raster.isolatedNoiseRate * 100).toFixed(1)}% / ${(raster.checkerRate * 100).toFixed(1)}%).`,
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
    structuralGate(profile, scene, craft),
  ];
};
