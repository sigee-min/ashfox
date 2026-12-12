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
