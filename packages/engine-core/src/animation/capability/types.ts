import type { ExportFormatProfile } from '../../model/exportFormat';

export type AnimationExportTarget = ExportFormatProfile['id'];

export type AnimationExportIssueCode =
  'mixed_interpolation' | 'rotation_precision' | 'timestamp_collision' | 'geckolib_multi_value';

export interface AnimationExportIssue {
  code: AnimationExportIssueCode;
  targetId: AnimationExportTarget;
  clipId: string;
  path: string;
  message: string;
  channelId?: string;
  triggerId?: string;
  keyframeId?: string;
}

export type AnimationExportAdaptationDisposition = 'omitted' | 'converted';

export type AnimationExportAdaptationCode =
  | 'animations_unsupported'
  | 'channels_missing'
  | 'channel_keys_missing'
  | 'sound_trigger'
  | 'particle_trigger'
  | 'timeline_trigger'
  | 'mixed_interpolation';

export interface AnimationExportAdaptation {
  disposition: AnimationExportAdaptationDisposition;
  code: AnimationExportAdaptationCode;
  targetId: AnimationExportTarget;
  clipId: string;
  path: string;
  message: string;
  channelId?: string;
  keyframeId?: string;
}

export interface ClipAnimationCapability {
  clipId: string;
  exportable: boolean;
  exportIssues: readonly AnimationExportIssue[];
  exportAdaptations: readonly AnimationExportAdaptation[];
}

export interface ProjectAnimationCapabilityReport {
  targetId: AnimationExportTarget;
  exportable: boolean;
  clips: readonly ClipAnimationCapability[];
}
