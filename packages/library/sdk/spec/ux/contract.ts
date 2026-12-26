/** Endpoints identify committed resources, independent of layout or visual order. */
export interface UxResource {
  readonly resource: string;
  readonly generation: number;
}
type UxAddress =
  | { readonly slot: string; readonly target?: never }
  | { readonly target: string; readonly slot?: never };
export type UxEndpoint = UxResource & UxAddress & { readonly revision: number };

export interface UxControl {
  readonly id: string;
  readonly endpoint: UxEndpoint;
  readonly bounds: readonly [x: number, y: number, width: number, height: number];
  readonly enabled: boolean;
  readonly selected?: boolean;
  readonly checked?: boolean;
  readonly value?: number;
}

export interface UxViewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly insets: readonly [left: number, top: number, right: number, bottom: number];
}

interface UxIdentity extends UxResource {
  readonly view: string;
  readonly requestId: number;
}

/** Command is a module's discriminated data union. Multi-resource commands include
 * their additional revisioned endpoints in that payload, committed atomically by the host. */
type UxTransaction = UxIdentity & UxAddress & { readonly expectedRevision: number };
export type UxMutation<Command> = UxTransaction & {
  readonly kind: 'commit';
  readonly command: Command;
};
export type UxRequest<Command> =
  UxMutation<Command> | (UxTransaction & { readonly kind: 'reconcile' });

export type UxResult = UxIdentity & {
  readonly kind: 'result';
  readonly status: 'accepted' | 'refused' | 'stale' | 'pending' | 'cancelled' | 'unknown';
};

export type UxEvent =
  | UxResult
  | { readonly kind: 'focus' | 'push'; readonly control: string }
  | { readonly kind: 'pop' | 'blur' | 'resume' | 'dispose' }
  | { readonly kind: 'disconnect'; readonly device: string }
  | { readonly kind: 'move'; readonly device: string; readonly point: readonly [number, number] }
  | {
      readonly kind: 'action';
      /** Increasing edge sequence across devices, unchanged on repeated fixed steps. */
      readonly edge: number;
      readonly action: string;
      readonly device: string;
      readonly phase: 'press' | 'release' | 'cancel' | 'activate';
      readonly point?: readonly [number, number];
    };

export interface UxFrame<Command> {
  readonly tick: number;
  readonly snapshot: readonly UxControl[];
  readonly viewport: UxViewport;
  readonly events: readonly UxEvent[];
  readonly bindings: readonly { readonly action: string; readonly command: Command }[];
  readonly reducedMotion?: boolean;
}

export interface UxAnchor {
  readonly id: string;
  readonly endpoint: UxEndpoint;
}

export interface UxCapture extends UxAnchor {
  readonly device: string;
  readonly action: string;
}

export interface UxSession<Command> {
  readonly view: string;
  readonly tick: number;
  readonly edge: number;
  readonly nextId: number;
  readonly mode: 'active' | 'blurred' | 'disposed';
  readonly focus: UxAnchor | null;
  readonly stack: readonly (UxAnchor | null)[];
  readonly capture: UxCapture | null;
  readonly pointer: { readonly device: string; readonly point: readonly [number, number] } | null;
  readonly open: readonly {
    readonly request: UxMutation<Command>;
    readonly reconciling: boolean;
  }[];
}

export type UxState = 'hover' | 'pressed' | 'focused' | 'pending';

export interface UxStep<Command> {
  readonly session: UxSession<Command>;
  readonly consumed: readonly string[];
  readonly captures: readonly {
    readonly kind: 'take' | 'release' | 'cancel';
    readonly owner: UxCapture;
  }[];
  readonly requests: readonly UxRequest<Command>[];
  readonly results: readonly UxResult[];
  readonly presentation: {
    readonly size: readonly [number, number];
    readonly reducedMotion: boolean;
    readonly focus: string | null;
    readonly controls: readonly (UxControl & {
      readonly states: readonly UxState[];
    })[];
  };
}
