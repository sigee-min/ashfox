import type * as THREE from 'three';
import type { ProjectDocument, SourceLocation } from '@ashfox/engine-core';
import type { loadModelGlbScene, ModelGlbMetaOptions } from '../glbModel';
import type { buildStructureScene, StructureObservationPayload } from '../glbStruct';
import type { loadVfxGlbScene, VfxObservationPayload } from '../glbVfx';
import type { AssetViewer } from '../viewer/assetViewer';

export interface DevInspectRef {
  readonly id: string;
  readonly symbol: string;
  readonly kind: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly sourceRef: string;
  readonly position?: readonly [number, number, number];
  readonly dims?: readonly [number, number, number];
}

export interface DevDiagnostic {
  readonly severity?: string;
  readonly code: string;
  readonly file?: string;
  readonly message: string;
  readonly hint?: string;
  readonly location?: SourceLocation;
}

/** One declared workspace entry the dev viewer can preview, addressed as `package/entry`. */
export interface DevEntryRef {
  readonly id: string;
  readonly packageName: string;
  readonly entryName: string;
  readonly file: string;
}

/** One playable sound variant: capture waveform bins plus the WAV bytes as base64. */
export interface DevSoundPreview {
  readonly label: string;
  readonly wave: readonly number[];
  readonly wav: string;
}

export interface DevViewerState {
  readonly revision: number;
  readonly ok: boolean;
  readonly kind: 'model' | 'structure' | 'sprite' | 'sound' | 'vfx' | 'world' | 'error';
  readonly entry: string;
  /** Selected entry id (`package/entry`); one of `products`. */
  readonly selected: string;
  readonly products: readonly DevEntryRef[];
  readonly auditScore: number | null;
  readonly auditDelta: number | null;
  readonly diagnostics: readonly DevDiagnostic[];
  readonly inspectRefs: readonly DevInspectRef[];
  readonly document?: ProjectDocument;
  readonly glbMeta?: ModelGlbMetaOptions;
  readonly structure?: StructureObservationPayload;
  readonly vfx?: VfxObservationPayload;
  readonly png?: string;
  /** What a published world holds, shown as text beside its picture. */
  readonly facts?: object;
  readonly spriteFilter?: 'nearest' | 'linear';
  readonly sounds?: readonly DevSoundPreview[];
}

export interface ViewerDom {
  readonly viewport: HTMLDivElement;
  readonly preview2d: HTMLDivElement;
  readonly titleEl: HTMLElement;
  readonly auditEl: HTMLElement;
  readonly inspectEl: HTMLElement;
  readonly copyBtn: HTMLButtonElement;
  readonly diagEl: HTMLElement;
  readonly entrySelect: HTMLSelectElement;
  readonly playback: HTMLElement;
}

export interface SceneMountLoaders {
  readonly loadModel: typeof loadModelGlbScene;
  readonly buildStructure: typeof buildStructureScene;
  readonly loadVfx: typeof loadVfxGlbScene;
}

export interface ViewerContext {
  readonly dom: ViewerDom;
  readonly viewer: AssetViewer;
  activeRefs: readonly DevInspectRef[];
  selectable: THREE.Object3D[];
  highlight: THREE.BoxHelper | null;
}
