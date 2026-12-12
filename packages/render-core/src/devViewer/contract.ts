import type * as THREE from 'three';
import type { ProjectDocument, SourceLocation } from '@ashfox/engine-core';
import type { ModelGlbMetaOptions } from '../glbModel';
import type { StructureObservationPayload } from '../glbStruct';
import type { VfxObservationPayload } from '../glbVfx';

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

export interface OrbitState {
  theta: number;
  phi: number;
  radius: number;
  target: THREE.Vector3;
}

export interface ViewerContext {
  readonly dom: ViewerDom;
  readonly renderer: THREE.WebGLRenderer;
  readonly createStudioEnvironment: typeof import('../viewportEnvironment').createStudioEnvironment;
  readonly camera: THREE.PerspectiveCamera;
  readonly orbit: OrbitState;
  activeRefs: readonly DevInspectRef[];
  selectable: THREE.Object3D[];
  highlight: THREE.BoxHelper | null;
  activeScene: THREE.Scene;
  disposeActive: () => void;
  environment: import('../viewportEnvironment').StudioEnvironment | null;
  /** Monotonic generation token for in-flight async viewer loads; incremented on every load and teardown. */
  loadToken: number;
  disposed: boolean;
  /** Per-frame timeline callback for authored motion (clips, VFX); null for static content. */
  tick: ((seconds: number) => void) | null;
}
