import type * as THREE from 'three';
import type { CompiledVfx, ProjectDocument } from '@ashfox/engine-core';
import type { StructureObservationPayload } from '../structureRender';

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
}

export interface DevViewerState {
  readonly revision: number;
  readonly ok: boolean;
  readonly kind: 'model' | 'structure' | 'sprite' | 'sound' | 'vfx' | 'world' | 'error';
  readonly entry: string;
  readonly auditScore: number | null;
  readonly auditDelta: number | null;
  readonly diagnostics: readonly DevDiagnostic[];
  readonly inspectRefs: readonly DevInspectRef[];
  readonly document?: ProjectDocument;
  readonly structure?: StructureObservationPayload;
  readonly vfx?: CompiledVfx;
  readonly png?: string;
  readonly wave?: readonly number[];
}

export interface ViewerDom {
  readonly viewport: HTMLDivElement;
  readonly preview2d: HTMLDivElement;
  readonly titleEl: HTMLElement;
  readonly auditEl: HTMLElement;
  readonly inspectEl: HTMLElement;
  readonly copyBtn: HTMLButtonElement;
  readonly diagEl: HTMLElement;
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
  readonly environmentTarget: THREE.WebGLRenderTarget;
  readonly camera: THREE.PerspectiveCamera;
  readonly orbit: OrbitState;
  activeRefs: readonly DevInspectRef[];
  selectable: THREE.Object3D[];
  highlight: THREE.BoxHelper | null;
  activeScene: THREE.Scene;
  disposeActive: () => void;
}
