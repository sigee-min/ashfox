/** Ownership of atlas PNG backing bytes after one world bundle build. */
export interface WorldAtlasPng {
  readonly bytes: Uint8Array;
  readonly ownership: 'retained' | 'disposable';
}
