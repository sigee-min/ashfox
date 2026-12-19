import { isWireRecord, wireRecordError, type WireTable } from './wire.ts';

export const failWorldWire = (message: string): never => {
  throw new Error(`World manifest: ${message}`);
};

export const checkWireRecord = (
  value: unknown,
  wire: WireTable,
  label: string,
  closed: boolean,
): Readonly<Record<string, unknown>> => {
  const error = wireRecordError(value, wire, label, closed);
  if (error !== null) failWorldWire(error);
  return isWireRecord(value) ? value : failWorldWire(`${label} must be an object`);
};

export const ASUB_WIRE = {
  magic: [65, 83, 85, 66],
  headerBytes: 12,
  version: 1,
  versionOff: 4,
  subResOff: 6,
  countOff: 8,
  recordBytes: 12,
  cellOff: 0,
  flagsOff: 2,
  skyOff: 3,
  floorOff: 4,
  ceilingOff: 8,
  walkable: 1,
  portal: 2,
  road: 4,
  skyScale: 255,
} as const;

/** Decodes sparse `ASUB` v1 subterranean spans with a caller-supplied record projection. */
export function readAsubSubData<T>(
  bytes: Uint8Array | undefined,
  project: (cellIdx: number, flags: number, sky: number, floorY: number, ceilingY: number) => T,
): { readonly subRes: number; readonly byCell: Map<number, T[]> } | undefined {
  const w = ASUB_WIRE;
  if (!bytes || bytes.byteLength < w.headerBytes || w.magic.some((b, i) => bytes[i] !== b)) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const subRes = view.getUint16(w.subResOff, true);
  const count = view.getUint32(w.countOff, true);
  if (
    view.getUint16(w.versionOff, true) !== w.version ||
    subRes <= 0 ||
    bytes.byteLength < w.headerBytes + count * w.recordBytes
  )
    return;
  const byCell = new Map<number, T[]>();
  for (let i = 0; i < count; i += 1) {
    const o = w.headerBytes + i * w.recordBytes;
    const cell = view.getUint16(o + w.cellOff, true);
    const rec = project(
      cell,
      view.getUint8(o + w.flagsOff),
      view.getUint8(o + w.skyOff),
      view.getFloat32(o + w.floorOff, true),
      view.getFloat32(o + w.ceilingOff, true),
    );
    const bucket = byCell.get(cell);
    if (bucket) bucket.push(rec);
    else byCell.set(cell, [rec]);
  }
  return { subRes, byCell };
}
