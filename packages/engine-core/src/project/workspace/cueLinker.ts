import type { HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import { compareText } from '@ashfox/internal-contracts';
import { formatDidYouMean } from '../source/suggest';
import {
  errorDiagnostic,
  sortWorkspaceDiagnostics,
  syntheticSourceRef,
  warningDiagnostic,
  type WorkspaceDiagnostic,
} from './diagnostic';

interface WorkspaceCueRecord {
  readonly clip: string;
  readonly kind: 'sound' | 'vfx' | 'event';
  readonly name: string;
  readonly anchor?: string;
}

export interface WorkspaceCueModelTarget {
  readonly modelId: string;
  readonly filePath: string;
  readonly anchors: readonly string[];
  readonly cues: readonly WorkspaceCueRecord[];
}

interface WorkspaceCueLinkInput {
  readonly isMultiAssetWorkspace: boolean;
  readonly strict?: boolean;
  readonly sounds: readonly string[];
  readonly vfx: readonly string[];
  readonly models: readonly WorkspaceCueModelTarget[];
}

/** Extracts declared anchors/bones and animation cues from one compiled model. */
export const collectModelCueTarget = (
  modelId: string,
  filePath: string,
  model: CompiledModel,
  hooks?: HooksDocument,
  extraAnchors?: readonly string[],
): WorkspaceCueModelTarget => {
  const anchorSet = new Set<string>([
    ...Object.keys(model.scene.nodes),
    ...(hooks?.anchors.map((a) => a.id) ?? []),
    ...(extraAnchors ?? []),
  ]);
  const cues: WorkspaceCueRecord[] = [];
  for (const clipName of Object.keys(model.animations).sort(compareText)) {
    const clip = model.animations[clipName]!;
    for (const cue of clip.cues ?? []) {
      cues.push(
        Object.freeze({
          clip: clipName,
          kind: cue.kind,
          name: cue.name,
          ...(cue.anchor !== undefined ? { anchor: cue.anchor } : {}),
        }),
      );
    }
  }
  return Object.freeze({
    modelId,
    filePath,
    anchors: Object.freeze([...anchorSet].sort(compareText)),
    cues: Object.freeze(cues),
  });
};

const checkModelCue = (
  model: WorkspaceCueModelTarget,
  cue: WorkspaceCueRecord,
  anchors: ReadonlySet<string>,
  sounds: ReadonlySet<string>,
  vfx: ReadonlySet<string>,
  input: WorkspaceCueLinkInput,
  diagnostics: WorkspaceDiagnostic[],
): void => {
  const ref = syntheticSourceRef(model.filePath);
  if (cue.anchor !== undefined && !anchors.has(cue.anchor)) {
    const hint = `Add anchor/bone "${cue.anchor}" to "${model.modelId}" or fix the cue anchor.`;
    const msg = `Model "${model.modelId}" clip "${cue.clip}" references missing anchor "${cue.anchor}".${formatDidYouMean(cue.anchor, model.anchors, 3)}`;
    diagnostics.push(errorDiagnostic('workspace.cue.missing_anchor', msg, ref, undefined, hint));
  }
  if (!input.isMultiAssetWorkspace) return;
  const emitRef = input.strict ? errorDiagnostic : warningDiagnostic;
  if (cue.kind === 'sound' && !sounds.has(cue.name)) {
    const hint = `Declare sound "${cue.name}" in the workspace or fix the cue ID.`;
    const msg = `Model "${model.modelId}" clip "${cue.clip}" references missing sound "${cue.name}".${formatDidYouMean(cue.name, input.sounds, 3)}`;
    diagnostics.push(emitRef('workspace.cue.missing_sound', msg, ref, undefined, hint));
  }
  if (cue.kind === 'vfx' && !vfx.has(cue.name)) {
    const hint = `Declare vfx "${cue.name}" in the workspace or fix the cue ID.`;
    const msg = `Model "${model.modelId}" clip "${cue.clip}" references missing vfx "${cue.name}".${formatDidYouMean(cue.name, input.vfx, 3)}`;
    diagnostics.push(emitRef('workspace.cue.missing_vfx', msg, ref, undefined, hint));
  }
};

/** Validates cross-domain `sound`/`vfx` cue IDs and per-model `at <anchor>` references. */
const validateWorkspaceCueLinks = (
  input: WorkspaceCueLinkInput,
): readonly WorkspaceDiagnostic[] => {
  const soundSet = new Set(input.sounds);
  const vfxSet = new Set(input.vfx);
  const diagnostics: WorkspaceDiagnostic[] = [];
  for (const model of input.models) {
    const anchorSet = new Set(model.anchors);
    for (const cue of model.cues) {
      checkModelCue(model, cue, anchorSet, soundSet, vfxSet, input, diagnostics);
    }
  }
  return sortWorkspaceDiagnostics(diagnostics);
};

/**
 * The one cue-link authority for directory workspaces, shared by the engine compiler and
 * the node build/check planner. Multi-asset scope counts declared manifest entries;
 * elaborated model variants are not entries.
 */
export const validateDirectoryCueLinks = (
  config: {
    readonly strictCues?: boolean;
    readonly packages: readonly { readonly manifest: { readonly entries: readonly unknown[] } }[];
  },
  links: Omit<WorkspaceCueLinkInput, 'isMultiAssetWorkspace' | 'strict'>,
): readonly WorkspaceDiagnostic[] => {
  const declared = config.packages.reduce((n, p) => n + p.manifest.entries.length, 0);
  return validateWorkspaceCueLinks({
    isMultiAssetWorkspace: declared > 1 || Boolean(config.strictCues),
    strict: config.strictCues,
    ...links,
  });
};
