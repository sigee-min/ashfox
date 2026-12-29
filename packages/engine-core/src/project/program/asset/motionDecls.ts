import type { LayerBlendMode, WaveKind } from '../../../animation/contract';
import type { ProgramExpr } from '../syntax/contract';
import type { SourceSpan } from '../../source/contract';
import type {
  AssetCurveDecl,
  AssetMotionChannel,
  AssetPropertyDecl,
  AssetQualifiedName,
} from './baseTypes';

export interface AssetKeyframeDecl {
  readonly kind: 'keyframe';
  readonly time: ProgramExpr;
  readonly value: ProgramExpr;
  readonly curve: AssetCurveDecl;
  readonly span: SourceSpan;
}

export interface AssetTrackDecl {
  readonly kind: 'track';
  readonly target: string;
  readonly property: AssetMotionChannel;
  readonly keyframes: readonly AssetKeyframeDecl[];
  readonly span: SourceSpan;
}

export interface AssetTracksDecl {
  readonly kind: 'tracks';
  readonly exported: boolean;
  readonly id: string;
  readonly tracks: readonly AssetTrackDecl[];
  readonly span: SourceSpan;
}

export interface AssetTrackBindingEntryDecl {
  readonly slot: string;
  readonly target: string;
  readonly span: SourceSpan;
}

export interface AssetTrackBindingDecl {
  readonly kind: 'track-binding';
  readonly tracks: AssetQualifiedName;
  readonly entries: readonly AssetTrackBindingEntryDecl[];
  readonly span: SourceSpan;
}

export interface AssetWaveArgDecl {
  readonly name: string | null;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export interface AssetWaveBindingDecl {
  readonly kind: 'wave-binding';
  readonly target: string;
  readonly property: AssetMotionChannel;
  readonly axis: 'x' | 'y' | 'z';
  readonly waveKind: WaveKind;
  readonly args: readonly AssetWaveArgDecl[];
  readonly scale: ProgramExpr | null;
  readonly span: SourceSpan;
}

export interface AssetPoseEntryDecl {
  readonly target: string;
  readonly property: AssetMotionChannel;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export interface AssetPoseDecl {
  readonly kind: 'pose';
  readonly id: string;
  readonly entries: readonly AssetPoseEntryDecl[];
  readonly span: SourceSpan;
}

export interface AssetModulePoseDecl extends AssetPoseDecl {
  readonly rig: AssetQualifiedName;
  readonly exported: boolean;
}

export interface AssetPoseKeyDecl {
  readonly kind: 'pose-key';
  readonly time: ProgramExpr;
  readonly pose: AssetQualifiedName;
  readonly curve: AssetCurveDecl;
  readonly span: SourceSpan;
}

export interface AssetGaitDecl {
  readonly kind: string;
  readonly properties: readonly AssetPropertyDecl[];
  readonly span: SourceSpan;
}

export interface AssetMotionLayerDecl {
  readonly kind: 'layer';
  readonly id: string;
  readonly mode: LayerBlendMode;
  readonly properties: readonly AssetPropertyDecl[];
  readonly gait: AssetGaitDecl | null;
  readonly tracks: readonly AssetTrackDecl[];
  readonly trackBindings?: readonly AssetTrackBindingDecl[];
  readonly waves: readonly AssetWaveBindingDecl[];
  readonly poseKeys: readonly AssetPoseKeyDecl[];
  readonly span: SourceSpan;
}

export interface AssetMotionIkDecl {
  readonly kind: 'motion-ik';
  readonly limb: string;
  readonly footLocks: readonly (readonly [ProgramExpr, ProgramExpr])[];
  readonly span: SourceSpan;
}

export interface AssetSecondaryDecl {
  readonly kind: 'secondary';
  readonly targetKind: 'chain' | 'joint';
  readonly targetId: string;
  readonly properties: readonly AssetPropertyDecl[];
  readonly span: SourceSpan;
}

export interface AssetCombatOpDecl {
  readonly kind: 'squash' | 'smear' | 'hitstop' | 'recoil';
  readonly target: string | null;
  readonly properties: readonly AssetPropertyDecl[];
  readonly timeRange: readonly [ProgramExpr, ProgramExpr] | null;
  readonly span: SourceSpan;
}

export interface AssetCueDecl {
  readonly kind: 'cue';
  readonly eventId?: string;
  readonly semantic?: import('../../../../../library/sdk/language/motion').CueSemantic;
  readonly cueKind: 'sound' | 'vfx' | 'event';
  readonly time: ProgramExpr;
  readonly endTime: ProgramExpr | null;
  readonly name: string;
  readonly anchor: string | null;
  readonly payload: readonly AssetPropertyDecl[];
  readonly span: SourceSpan;
}

export interface AssetExpressionEntryDecl {
  readonly kind: 'expression-entry';
  readonly startTime: ProgramExpr;
  readonly endTime: ProgramExpr | null;
  readonly variant: string;
  readonly aperture: Readonly<{
    stages: readonly string[];
    close: ProgramExpr;
    reopen: ProgramExpr;
    stagger: ProgramExpr;
  }> | null;
  readonly span: SourceSpan;
}

export interface AssetExpressionSlotTrackDecl {
  readonly kind: 'expression-track';
  readonly slot: string;
  readonly entries: readonly AssetExpressionEntryDecl[];
  readonly span: SourceSpan;
}

export interface AssetMotionDecl {
  readonly kind: 'motion';
  readonly requiredJoints?: readonly AssetQualifiedName[];
  readonly exported: boolean;
  readonly id: string;
  readonly rig: AssetQualifiedName;
  readonly properties: readonly AssetPropertyDecl[];
  readonly tracks: readonly AssetTrackDecl[];
  readonly trackBindings?: readonly AssetTrackBindingDecl[];
  readonly expressions?: readonly AssetExpressionSlotTrackDecl[];
  readonly layers: readonly AssetMotionLayerDecl[];
  readonly waves: readonly AssetWaveBindingDecl[];
  readonly poses: readonly AssetPoseDecl[];
  readonly poseKeys: readonly AssetPoseKeyDecl[];
  readonly iks: readonly AssetMotionIkDecl[];
  readonly secondaries: readonly AssetSecondaryDecl[];
  readonly combatOps: readonly AssetCombatOpDecl[];
  readonly cues: readonly AssetCueDecl[];
  readonly span: SourceSpan;
}

// Both parsed library exports and selected, typed clips carry the same expression references.
export const expressionRequirements = (track: {
  readonly entries: readonly {
    readonly variant: string;
    readonly aperture: { readonly stages: readonly string[] } | null;
    readonly span: SourceSpan;
  }[];
}) => {
  const required = new Map<string, SourceSpan>();
  for (const entry of track.entries)
    for (const id of [entry.variant, ...(entry.aperture?.stages ?? [])])
      if (!required.has(id)) required.set(id, entry.span);
  return required;
};
