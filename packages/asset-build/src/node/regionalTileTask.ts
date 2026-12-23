/** One tile job of a regional world on a pool worker. */
import { deserialize } from 'node:v8';
import {
  runRegionalJob,
  type BuiltTile,
  type RegionalContext,
  type RegionalJob,
} from '@ashfox/engine-core/exports/regional';

export interface RegionalTileTask {
  readonly kind: 'build-regional-tile';
  /** Names the context, which a worker reads once. */
  readonly key: string;
  readonly context: SharedArrayBuffer;
  readonly job: RegionalJob;
}

export interface RegionalTileReply {
  readonly kind: 'build-regional-tile';
  readonly built: BuiltTile;
}

let held: { readonly key: string; readonly context: RegionalContext } | undefined;

export const runRegionalTileTask = (task: RegionalTileTask): RegionalTileReply => {
  if (held?.key !== task.key) {
    held = { key: task.key, context: deserialize(new Uint8Array(task.context)) as RegionalContext };
  }
  return { kind: task.kind, built: runRegionalJob(task.job, held.context) };
};
