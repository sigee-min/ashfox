import type { HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import { compareText } from '@ashfox/internal-contracts';
import { choices } from '@ashfox/internal-contracts';
import {
  errorDiagnostic,
  sortWorkspaceDiagnostics,
  syntheticSourceRef,
  warningDiagnostic,
  type WorkspaceDiagnostic,
} from './diagnostic';

interface WorkspaceCueRecord {
  /** Authored motion name (the clip id is a content hash authors cannot map back to source). */
  readonly clip: string;
  readonly time: number;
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
  const clips = Object.values(model.animations).sort(
    (a, b) => compareText(a.name, b.name) || compareText(a.id, b.id),
  );
  for (const clip of clips) {
    for (const cue of clip.cues ?? []) {
      cues.push(
        Object.freeze({
          clip: clip.name,
          time: cue.time,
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
  const where = `Model "${model.modelId}" motion "${cue.clip}" cue at ${cue.time}s`;
  if (cue.anchor !== undefined && !anchors.has(cue.anchor)) {
    const hint = `Add anchor/bone "${cue.anchor}" to "${model.modelId}" or fix the cue anchor.`;
    const msg = `${where} references missing anchor "${cue.anchor}".`;
    diagnostics.push(
      errorDiagnostic(
        'workspace.cue.missing_anchor',
        msg,
        ref,
        undefined,
        hint,
        choices(cue.anchor, model.anchors, 'reference', 3),
      ),
    );
  }
  if (!input.isMultiAssetWorkspace) return;
  const emitRef = input.strict ? errorDiagnostic : warningDiagnostic;
  if (cue.kind === 'sound' && !sounds.has(cue.name)) {
    const hint = `Declare sound "${cue.name}" in the workspace or fix the cue ID.`;
    const msg = `${where} references missing sound "${cue.name}".`;
    diagnostics.push(
      emitRef(
        'workspace.cue.missing_sound',
        msg,
        ref,
        undefined,
        hint,
        choices(cue.name, input.sounds, 'reference', 3),
      ),
    );
  }
  if (cue.kind === 'vfx' && !vfx.has(cue.name)) {
    const hint = `Declare vfx "${cue.name}" in the workspace or fix the cue ID.`;
    const msg = `${where} references missing vfx "${cue.name}".`;
    diagnostics.push(
      emitRef(
        'workspace.cue.missing_vfx',
        msg,
        ref,
        undefined,
        hint,
        choices(cue.name, input.vfx, 'reference', 3),
      ),
    );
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
