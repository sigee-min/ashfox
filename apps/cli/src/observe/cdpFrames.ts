const DEFAULT_MAX_CDP_BUFFER_BYTES = 96 * 1024 * 1024;

/** Accumulates NUL-delimited CDP pipe chunks in O(N) before draining complete frames. */
export class CdpFrameBuffer {
  private chunks: Buffer[] = [];
  private totalLength = 0;

  constructor(private readonly maxBytes = DEFAULT_MAX_CDP_BUFFER_BYTES) {}

  reset(): void {
    this.chunks = [];
    this.totalLength = 0;
  }

  push(chunk: Buffer): readonly string[] | null {
    if (chunk.length === 0) return [];
    this.chunks.push(chunk);
    this.totalLength += chunk.length;
    if (this.totalLength > this.maxBytes) {
      this.reset();
      return null;
    }
    if (chunk.indexOf(0) < 0) return [];
    return this.drainFrames();
  }

  private drainFrames(): string[] {
    const combined =
      this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalLength);
    const frames: string[] = [];
    let start = 0;
    let end = combined.indexOf(0, start);
    while (end >= 0) {
      frames.push(combined.toString('utf8', start, end));
      start = end + 1;
      end = combined.indexOf(0, start);
    }
    const remainder = combined.length - start;
    if (remainder > 0) {
      this.chunks = [Buffer.from(combined.subarray(start))];
      this.totalLength = remainder;
    } else {
      this.reset();
    }
    return frames;
  }
}
