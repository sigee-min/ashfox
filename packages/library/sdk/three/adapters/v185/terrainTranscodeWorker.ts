/**
 * Typed self-contained Web Worker entry for Basis Universal KTX2 2D-array transcoding.
 *
 * Serialized into a Blob URL via `Function.prototype.toString()` so the worker stays
 * fully type-checked and linted as TypeScript while working identically inside native
 * ESM, emitted `ashfox-three.ts`, and IIFE browser bundles without external worker files.
 */

interface TranscodeWorkerLevel {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

interface TranscodeWorkerRequest {
  readonly id: number;
  readonly jsText: string;
  readonly wasmBytes: ArrayBuffer;
  readonly ktxBytes: ArrayBuffer;
  readonly basisFormat: number;
  readonly expectedLayers?: number;
  readonly expectedTilePx?: number;
  readonly expectedMips?: number;
}

interface TranscodeWorkerResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly levels?: TranscodeWorkerLevel[];
  readonly error?: string;
}

interface BasisKtx2File {
  isValid(): boolean;
  startTranscoding(): boolean;
  getLayers(): number;
  getWidth(): number;
  getHeight(): number;
  getLevels(): number;
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  transcodeImage(
    dst: Uint8Array,
    level: number,
    layer: number,
    face: number,
    format: number,
    flags: number,
    channel0: number,
    channel1: number,
  ): boolean;
  close(): void;
  delete(): void;
}

interface BasisTranscoderModule {
  readonly KTX2File: new (data: Uint8Array) => BasisKtx2File;
  initializeBasis(): void;
}

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<TranscodeWorkerRequest>) => void) | null;
  postMessage(message: TranscodeWorkerResponse, transfer?: Transferable[]): void;
}

/** Self-contained helper extracting and transcoding all mips/layers of one KTX2 payload. */
function transcodeKtx2File(
  mod: BasisTranscoderModule,
  data: TranscodeWorkerRequest,
): {
  readonly levels: TranscodeWorkerLevel[];
  readonly transfers: Transferable[];
} {
  const kf = new mod.KTX2File(new Uint8Array(data.ktxBytes));
  try {
    if (!kf.isValid() || !kf.startTranscoding()) {
      throw new Error('Invalid KTX2 array payload');
    }
    const layers = kf.getLayers() || 1;
    const width = kf.getWidth();
    const height = kf.getHeight();
    const mips = kf.getLevels();
    if (
      data.expectedLayers !== undefined &&
      (layers !== data.expectedLayers ||
        width !== data.expectedTilePx ||
        height !== data.expectedTilePx ||
        mips !== data.expectedMips)
    ) {
      throw new Error(`KTX2 payload mismatch: ${width}x${height}x${layers} mips=${mips}`);
    }
    const levels: TranscodeWorkerLevel[] = [];
    const transfers: Transferable[] = [];
    for (let lv = 0; lv < mips; lv += 1) {
      const lw = Math.max(1, width >> lv);
      const lh = Math.max(1, height >> lv);
      const perLayer = kf.getImageTranscodedSizeInBytes(lv, 0, 0, data.basisFormat);
      if (!perLayer || perLayer <= 0) {
        throw new Error(`Zero transcoded size at level ${lv}`);
      }
      const packed = new Uint8Array(perLayer * layers);
      const scratch = new Uint8Array(perLayer);
      for (let layer = 0; layer < layers; layer += 1) {
        if (!kf.transcodeImage(scratch, lv, layer, 0, data.basisFormat, 0, -1, -1)) {
          throw new Error(`KTX2 transcode failed at level ${lv} layer ${layer}`);
        }
        packed.set(scratch, layer * perLayer);
      }
      levels.push({ width: lw, height: lh, data: packed });
      transfers.push(packed.buffer);
    }
    return { levels, transfers };
  } finally {
    kf.close();
    kf.delete();
  }
}

interface BasisModuleInit extends Partial<BasisTranscoderModule> {
  readonly wasmBinary: ArrayBuffer;
  onRuntimeInitialized: () => void;
}

/** Self-contained worker body (references only `transcodeKtx2File` serialized beside it). */
function transcodeKtx2WorkerEntry(scope: WorkerScopeLike): void {
  let modPromise: Promise<BasisTranscoderModule> | null = null;
  const initMod = (jsText: string, wasmBytes: ArrayBuffer): Promise<BasisTranscoderModule> => {
    if (!modPromise) {
      modPromise = new Promise<BasisTranscoderModule>((resolve, reject) => {
        const getFactory = new Function(
          `${jsText}; return typeof BASIS !== "undefined" ? BASIS : self.BASIS;`,
        ) as () => (opts: BasisModuleInit) => unknown;
        const factory = getFactory();
        if (typeof factory !== 'function') {
          reject(new Error('Basis transcoder factory (BASIS) not found'));
          return;
        }
        const basisModule: BasisModuleInit = {
          wasmBinary: wasmBytes,
          onRuntimeInitialized: () => {
            try {
              if (!basisModule.KTX2File || !basisModule.initializeBasis) {
                throw new Error('Basis transcoder runtime missing exports');
              }
              basisModule.initializeBasis();
              resolve({
                KTX2File: basisModule.KTX2File,
                initializeBasis: basisModule.initializeBasis,
              });
            } catch (err) {
              reject(err);
            }
          },
        };
        factory(basisModule);
      });
    }
    return modPromise;
  };
  scope.onmessage = async (ev: MessageEvent<TranscodeWorkerRequest>): Promise<void> => {
    try {
      const mod = await initMod(ev.data.jsText, ev.data.wasmBytes);
      const { levels, transfers } = transcodeKtx2File(mod, ev.data);
      scope.postMessage({ id: ev.data.id, ok: true, levels }, transfers);
    } catch (err) {
      scope.postMessage({
        id: ev.data.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

/** Creates a revocable Blob URL running the typed KTX2 transcoder worker. */
export const createTerrainTranscodeWorkerUrl = (): string =>
  URL.createObjectURL(
    new Blob([`${transcodeKtx2File.toString()}\n(${transcodeKtx2WorkerEntry.toString()})(self)`], {
      type: 'application/javascript',
    }),
  );
