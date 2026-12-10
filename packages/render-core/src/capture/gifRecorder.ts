/// <reference path="../gifenc.d.ts" />
import { GIFEncoder, applyPalette, quantize } from 'gifenc';

const DEFAULT_MAX_GIF_BYTES = 32 * 1024 * 1024;
const GIF_MAX_COLORS = 128;

interface GifFrameRecorderOptions {
  readonly width: number;
  readonly height: number;
  readonly maxBytes?: number;
  readonly oneBitAlpha?: boolean;
}

/** Single-authority `gifenc` frame quantizer, palette encoder, and byte-budget guard. */
export class GifFrameRecorder {
  private readonly encoder = GIFEncoder();
  private readonly width: number;
  private readonly height: number;
  private readonly maxBytes: number;
  private readonly oneBitAlpha?: boolean;
  private frameCount = 0;

  constructor(options: GifFrameRecorderOptions) {
    this.width = options.width;
    this.height = options.height;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_GIF_BYTES;
    this.oneBitAlpha = options.oneBitAlpha;
  }

  addFrame(context: Pick<CanvasRenderingContext2D, 'getImageData'>, delayMs: number): void {
    const rgba = context.getImageData(0, 0, this.width, this.height).data;
    const palette = quantize(rgba, GIF_MAX_COLORS, {
      format: 'rgba4444',
      ...(this.oneBitAlpha === undefined ? {} : { oneBitAlpha: this.oneBitAlpha }),
    });
    const transparentIndex = palette.findIndex((color) => color.length === 4 && color[3] === 0);
    this.encoder.writeFrame(applyPalette(rgba, palette, 'rgba4444'), this.width, this.height, {
      palette,
      delay: delayMs,
      repeat: this.frameCount === 0 ? 0 : undefined,
      transparent: transparentIndex >= 0,
      transparentIndex: transparentIndex >= 0 ? transparentIndex : undefined,
      dispose: 2,
    });
    this.frameCount += 1;
    this.assertByteBudget();
  }

  finish(): Uint8Array {
    this.encoder.finish();
    this.assertByteBudget();
    return this.encoder.bytes();
  }

  private assertByteBudget(): void {
    const byteLength = this.encoder.bytesView().byteLength;
    if (byteLength > this.maxBytes) {
      throw new Error(
        `GIF exceeds the ${this.maxBytes}-byte budget (${byteLength} bytes encoded).`,
      );
    }
  }
}
